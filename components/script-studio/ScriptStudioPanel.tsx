'use client';

import { uploadImages } from '@/lib/image-upload-client';

import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTeamStepPreview, useTeamViewConfigCache } from '@/components/team/TeamViewContext';
import { afterStepPaint } from '@/components/workbench/after-step-paint';
import { Icon } from '@/components/ui/Icon';
import { ToolbarButton } from '@/components/ui/Appearance';
import type {
  ScriptStudioScriptContent,
  ScriptStudioTaskSnapshot,
} from '@/lib/script-studio/types';
import {
  type ScriptProductionMode,
  SCRIPT_GENERATION_UI_OPTIONS,
  SCRIPT_TARGET_DURATION_OPTIONS,
} from '@/lib/script-studio/generation-contract';
import TemplateRewritePicker from './TemplateRewritePicker';
import ScriptTemplateSwitchDialog from './ScriptTemplateSwitchDialog';
import { ScriptNarration } from './ScriptNarration';
import SellingPointEvidence from './SellingPointEvidence';
import { diffMarkWords } from '@/lib/script-studio/diff-mark';
import {
  describeTemplateSelection,
  extractionProgress,
  extractionResultMessage,
  hasLibraryRevisionReceipt,
  initialPanelProviderId,
  providerStorageKey,
  scriptLiveMetrics,
  scriptTaskFailureMessage,
  summarizeSellingPoints,
} from '@/lib/script-studio/panel-rules';
import { readTeamModels } from '@/lib/team-session-config';
import { toPreviewThumbnailUrl } from '@/lib/media-core/preview-thumbnail-url';

interface Props {
  projectId: string;
  active?: boolean;
  hideTechnicalDetails?: boolean;
  onGoStep?: (step: 'video') => void;
}

function scriptTaskPreview(task: ScriptStudioTaskSnapshot): ScriptStudioTaskSnapshot | null {
  if (task.status !== 'queued' && task.status !== 'running') return null;
  return {
    id: task.id, projectId: task.projectId, mode: task.mode, status: task.status,
    currentStage: task.currentStage, requestedCount: task.requestedCount,
    succeededCount: task.succeededCount, failedCount: task.failedCount,
    startedAt: task.startedAt, updatedAt: task.updatedAt,
    requestKey: '', errorCode: null, errorMessage: null, libraryRevisionId: null,
    inputSnapshot: {
      providerModel: task.inputSnapshot.providerModel,
      extractOnly: task.inputSnapshot.extractOnly,
      targetDurationSec: task.inputSnapshot.targetDurationSec,
      requestedCount: task.inputSnapshot.requestedCount,
      productionMode: task.inputSnapshot.productionMode,
    },
    stages: task.stages.map(({ seq, stage, status, startedAt, finishedAt }) => (
      { seq, stage, status, startedAt, finishedAt, payload: {}, errorCode: null }
    )),
  };
}

interface Asset {
  id: string;
  filename: string;
  imageUrl?: string;
  role: string;
  usage?: string;
}

interface ScriptProviderView {
  id: string;
  name: string;
  model: string;
  configured: boolean;
  supportsVision: boolean;
  executionScope: 'external' | 'company';
}

function providerOptionLabel(provider: ScriptProviderView, hideTechnicalDetails: boolean): string {
  if (hideTechnicalDetails) return provider.model;
  const nameAlreadyIncludesModel = provider.name.toLocaleLowerCase().includes(provider.model.toLocaleLowerCase());
  const identity = nameAlreadyIncludesModel ? provider.name : `${provider.name} · ${provider.model}`;
  return `${identity} · ${provider.executionScope === 'company' ? '需要公司内网' : '外部直连'}`;
}

interface ScriptView {
  id: string;
  scriptCode?: string;
  projectId: string;
  shotSetId: string | null;
  currentRevisionId: string | null;
  generationTaskId?: string | null;
  createdAt: string;
  updatedAt: string;
  currentRevision?: {
    id: string;
    revisionNumber: number;
    origin: string;
    contentJson: string;
    targetDurationSec: number;
    estimatedDurationSec: number | null;
    validationJson?: string;
    templateId: string;
    templateVersion: number;
    templateRationale: string;
    createdAt: string;
  } | null;
}

interface RevisionView {
  id: string;
  revisionNumber: number;
  origin: string;
  contentJson: string;
  targetDurationSec: number;
  templateId: string;
  createdAt: string;
}

interface LibraryRevisionViewLite {
  id: string;
  revisionNumber: number;
  productName?: string;
  category?: string;
  brand?: string;
  updatedAt?: string;
  createdAt?: string;
  sellingPoints: Array<{
    id: string;
    seq: number;
    title: string;
    factText: string;
    usable: number;
    disabledByUser: number;
    evidenceGate: string;
    riskLevel?: string;
    evidenceRefsJson?: string;
    detailText?: string;
    detailStatus?: 'missing' | 'verified' | 'unverified';
  }>;
}

interface ScriptWorkspaceProjection {
  scripts: ScriptView[];
  library: LibraryRevisionViewLite | null;
  tasks: ScriptStudioTaskSnapshot[];
}

function parseEvidenceRefsDisplay(evidenceRefsJson?: string): string {
  try {
    const refs: unknown = JSON.parse(evidenceRefsJson || '[]');
    if (!Array.isArray(refs) || refs.length === 0) return '';
    return refs
      .map((raw) => {
        const ref = raw && typeof raw === 'object' ? raw as { pageIndex?: unknown; tileRef?: unknown } : {};
        const page = typeof ref.pageIndex === 'number' ? ref.pageIndex + 1 : 1;
        const tile = typeof ref.tileRef === 'string' && ref.tileRef.trim() ? ` ${ref.tileRef.trim()}` : '';
        return `第${page}页${tile}`;
      })
      .join(' · ');
  } catch {
    return '';
  }
}

type StageView = ScriptStudioTaskSnapshot['stages'][number];

const STAGE_LABELS: Record<string, string> = {
  input_check: '整理输入与资源检查',
  read_pages: '读取详情页图片',
  extract: '提取、归并并筛选卖点',
  evidence_gate: '检查卖点与来源',
  organize: '整理核心卖点与详解',
  save_library: '保存产品卖点库',
  load_library: '读取已有卖点库',
  distill: '把已核验事实提炼为购买理由短句',
  plan: '规划创意方向与模板',
  generate: '生成脚本方案',
  validate: '执行时长、结构、事实和重复度检查',
};

// 原型「阶段 n · xxx」kicker 用的短名。
const STAGE_KICKERS: Record<string, string> = {
  input_check: '准备任务',
  read_pages: '视觉读取',
  extract: '卖点提炼',
  evidence_gate: '卖点检查',
  organize: '卖点组织',
  save_library: '资产固化',
  load_library: '资产复用',
  distill: '购买理由',
  plan: '创意规划',
  generate: '文案生成',
  validate: '完成检查',
};

// 每个阶段的一句固定说明（原型 copy），真实数字放产物小卡。
const STAGE_COPY: Record<string, string> = {
  input_check: '检查图片数量、目标时长和创作要求，随后开始读取详情页。',
  read_pages: '合适尺寸的裁切图直接读取，长详情页自动分段处理。',
  extract: '识别商品名称、结构与规格文案；相同意思会合并，没有图片证据的表达不会当作事实。',
  evidence_gate: '检查信息完整性与来源位置，排除促销内容。有疑问时可展开来源图手动核对。',
  organize: '把相关结构、参数和使用意义组织成完整卖点，保留各项事实与适用条件。',
  save_library: '把本次识别结果固定为产品资产，之后再生成一版或一组都直接复用、不再重新看图。',
  load_library: '直接读取已保存的卖点与证据，减少等待，也避免同一详情页每次识别结果不一致。',
  distill: '在证据之上把事实归并成购买理由与推荐短句，未确认前只作展示，脚本仍使用原始事实。',
  plan: '结合时长、人群与创作要求，把每条脚本分配到不同的切入角度。',
  generate: '为每个方案匹配不同表达结构，并把选择结果与理由展示出来。',
  validate: '检查口播时长预算和方案之间的差异，通过后才能进入人工选择。',
};

// 两种模式的完整阶段数，用于进度条；只按真实完成的阶段推进，不做虚假百分比。
const MODE_STAGE_TOTAL: Record<string, number> = {
  first_extraction: 10,
  reuse: 6,
};

const ORIGIN_LABELS: Record<string, string> = {
  ai_generate: 'AI 初稿',
  ai_regenerate: 'AI 再生成',
  manual_edit: '手动编辑',
};

function parseContent(json: string): ScriptStudioScriptContent | null {
  try {
    const value = JSON.parse(json);
    if (!value || typeof value !== 'object') return null;
    return value as ScriptStudioScriptContent;
  } catch {
    return null;
  }
}

function durationLabel(seconds: number): string {
  return `${seconds} 秒`;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function timeLabel(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function elapsedSeconds(start: string | null | undefined, end: string | null | undefined, nowMs: number): number {
  if (!start) return 0;
  const startMs = new Date(start).getTime();
  if (!Number.isFinite(startMs)) return 0;
  const endMs = end ? new Date(end).getTime() : nowMs;
  if (!Number.isFinite(endMs)) return 0;
  return Math.max(0, (endMs - startMs) / 1000);
}

function formatElapsed(seconds: number): string {
  if (seconds < 0.5) return '';
  if (seconds >= 60) return `${Math.floor(seconds / 60)} 分 ${Math.round(seconds % 60)} 秒`;
  return `${Math.round(seconds)} 秒`;
}

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// 时间线阶段名下的一句说明：进行中给动作提示，完成后给真实结果。
function stageMessage(stage: StageView, task: ScriptStudioTaskSnapshot): string {
  const payload = stage.payload || {};
  if (stage.stage === 'extract') {
    const { candidateCount, productName, queued, running, reason } = extractionProgress(stage, task);
    if (queued) return '等待识图名额';
    if (running) return '正在识别图片中的商品信息与卖点文案';
    const identity = [productName, payload.brand, payload.category].map(asText).filter(Boolean).join(' · ');
    const count = candidateCount === undefined ? '' : `归并后得到候选卖点 ${candidateCount} 条`;
    return [identity && `识别商品：${identity}`, count, reason].filter(Boolean).join(' · ') || '未记录候选卖点结果';
  }
  if (stage.status === 'running') {
    const runningHints: Record<string, string> = {
      read_pages: '正在读取图片，长图会自动分段',
      evidence_gate: '正在检查卖点内容和来源位置',
      organize: '正在把参数、结构和使用意义组织成完整卖点',
      generate: '正在按创意方向撰写口播脚本',
      validate: '正在检查时长与方案差异',
    };
    return runningHints[stage.stage] || '正在处理';
  }
  switch (stage.stage) {
    case 'input_check': {
      const mode = asText(payload.mode) === 'reuse' ? '复用已有卖点库' : '首次提取卖点';
      if (payload.extractOnly === true) return `仅提取卖点建库，不生成脚本 · 目标 ${payload.targetDurationSec ?? '-'} 秒 · ${mode}`;
      return `目标 ${payload.targetDurationSec ?? '-'} 秒 · 生成 ${payload.requestedCount ?? '-'} 条 · ${mode}`;
    }
    case 'read_pages':
      return `读取 ${payload.imageCount ?? 0} 张详情页，切分为 ${payload.totalTiles ?? 0} 个可读区域${payload.degraded ? '（超长图已自动压缩）' : ''}`;
    case 'evidence_gate':
      if (payload.manualReview === true) return `候选 ${payload.total ?? 0} 条：可用 ${payload.usable ?? 0} 条，排除 ${payload.failed ?? 0} 条 · 来源复核按需手动进行`;
      return `候选 ${payload.total ?? 0} 条：可用 ${payload.usable ?? 0} 条，排除 ${payload.failed ?? 0} 条，其中 ${payload.highRiskVerified ?? 0} 条高风险卖点通过二次证据检查`;
    case 'save_library':
      return hasLibraryRevisionReceipt(stage) ? `卖点库已保存为 V${payload.revisionNumber ?? '-'}，后续生成直接复用` : '';
    case 'organize':
      return `已将 ${payload.factCount ?? 0} 条支撑事实整理为 ${payload.sellingPointCount ?? 0} 条核心卖点与详解`;
    case 'load_library':
      return `复用卖点库 V${payload.revisionNumber ?? '-'}，跳过详情页识别`;
    case 'plan': {
      const planCount = Array.isArray(payload.plans) ? payload.plans.length : null;
      const profile = payload.audienceProfile && typeof payload.audienceProfile === 'object'
        ? payload.audienceProfile as { summary?: unknown; degraded?: unknown }
        : null;
      const audienceText = profile && asText(profile.summary)
        ? `受众画像：${asText(profile.summary)}${profile.degraded === true ? '（本地推导）' : ''}`
        : (asText(payload.audience) ? `受众：${asText(payload.audience)}` : '');
      return `${audienceText ? `${audienceText} · ` : ''}${asText(payload.tone) ? `风格：${asText(payload.tone)} · ` : ''}规划 ${planCount ?? '-'} 个创意方向`;
    }
    case 'generate': {
      const errors = Array.isArray(payload.errors) ? payload.errors.filter((item) => asText(item)).length : 0;
      return `已生成 ${payload.generated ?? 0}/${payload.requested ?? '-'} 条${errors > 0 ? `，${errors} 条失败可补跑` : ''}`;
    }
    case 'validate':
      return `通过 ${payload.passed ?? 0} 条${Number(payload.failed) > 0 ? `，未通过 ${payload.failed} 条` : ''}`;
    default:
      return '';
  }
}

interface ArtifactItem {
  label: string;
  title: string;
  copy: string;
}

// 右侧产物区：标题按阶段状态给结果导向文案，items 用真实 payload 数字。
function stageArtifact(stage: StageView | undefined, task: ScriptStudioTaskSnapshot): {
  kicker: string;
  title: string;
  copy: string;
  status: string;
  items: ArtifactItem[];
} {
  if (!stage) {
    return {
      kicker: '准备任务',
      title: '排队等待调度',
      copy: '任务已创建，调度器领取后开始处理。',
      status: '排队中',
      items: [],
    };
  }
  const payload = stage.payload || {};
  const running = stage.status === 'running';
  const kicker = `阶段 ${stage.seq} · ${STAGE_KICKERS[stage.stage] || stage.stage}`;
  const base = { kicker, copy: STAGE_COPY[stage.stage] || '', status: running ? '进行中' : stage.status === 'failed' ? '未通过' : '已完成' };
  switch (stage.stage) {
    case 'input_check':
      return {
        ...base,
        title: running ? '正在整理输入内容' : '输入已整理完成',
        items: [
          { label: '目标时长', title: `${payload.targetDurationSec ?? task.inputSnapshot.targetDurationSec ?? '-'} 秒`, copy: 'AI 按口播速度控制正文长度' },
          { label: '生成数量', title: `${payload.requestedCount ?? task.requestedCount} 条并列方案`, copy: asText(payload.mode) === 'reuse' ? '复用已有卖点库' : '每条使用不同切入角度' },
        ],
      };
    case 'read_pages':
      return {
        ...base,
        title: running ? '正在理解详情页内容' : `已读取 ${payload.imageCount ?? 0} 张详情页`,
        items: [
          { label: '检测到图片', title: `共 ${payload.imageCount ?? '-'} 张详情页`, copy: '逐张识别后合并理解全部内容' },
          { label: '可读区域', title: `${payload.totalTiles ?? '-'} 个切片`, copy: payload.degraded ? '超长图已自动压缩分条' : '按阅读顺序排列' },
        ],
      };
    case 'extract': {
      const extraction = extractionProgress(stage, task);
      const { candidateCount, productName, reason, stopped, failed } = extraction;
      if (extraction.queued) return { ...base, title: '等待识图名额', status: '排队中', copy: '有可用名额后会自动继续。', items: [] };
      const knownCount = candidateCount !== undefined;
      return {
        ...base,
        status: stopped ? '已停止' : failed ? '未通过' : extraction.running ? '进行中' : '已完成',
        title: extraction.running ? '正在提取并归并卖点' : reason || (knownCount ? `已找到 ${candidateCount} 条候选卖点` : '未记录候选卖点结果'),
        copy: reason ? '' : base.copy,
        items: [
          { label: '商品初判', title: productName || (extraction.running ? '识别中' : '未取得结果'), copy: [payload.brand, payload.category].map(asText).filter(Boolean).join(' · ') },
          { label: '候选卖点', title: knownCount ? `${candidateCount} 条` : extraction.running ? '提取中' : '未取得结果',
            copy: candidateCount ? (failed ? '仅显示已取得的候选' : '相同意思已合并，保留证据来源') : '' },
        ],
      };
    }
    case 'evidence_gate':
      return {
        ...base,
        title: running ? '正在检查卖点与来源' : `${payload.usable ?? 0} 条卖点可用`,
        items: [
          { label: '可用卖点', title: `${payload.usable ?? '-'} / ${payload.total ?? '-'} 条`, copy: '促销与未通过核验的不会写入脚本' },
          payload.manualReview === true
            ? { label: '来源复核', title: '按需手动核对', copy: '可展开卖点来源图检查小字、数值与配置' }
            : { label: '高风险核验', title: `${payload.highRiskVerified ?? 0} 条通过二次证据检查`, copy: '数字、材质、认证类逐条核验' },
        ],
      };
    case 'save_library':
      if (!hasLibraryRevisionReceipt(stage)) {
        return { ...base, title: running ? '正在保存卖点库' : '暂无卖点库保存记录', items: [] };
      }
      return {
        ...base,
        title: '卖点已保存为产品资产',
        items: [
          { label: '资产状态', title: `产品卖点库 · V${payload.revisionNumber ?? '-'} 已保存`, copy: '每条保留来源与置信度' },
          { label: '复用规则', title: '后续生成跳过识图', copy: '需要更新时再补充或替换详情页' },
        ],
      };
    case 'load_library':
      return {
        ...base,
        title: '已跳过详情页识别',
        items: [
          { label: '本次输入', title: `产品卖点库 · V${payload.revisionNumber ?? '-'}`, copy: '读取已有结构化资产' },
          { label: '节省步骤', title: '不重新拆图 / 不重新识别', copy: '只重新做创意规划和生成' },
        ],
      };
    case 'plan': {
      const plans = Array.isArray(payload.plans) ? payload.plans as Array<Record<string, unknown>> : [];
      return {
        ...base,
        title: running ? '正在拆分创意方向' : `已拆出 ${plans.length} 个方向`,
        items: plans.slice(0, 2).map((plan, index) => ({
          label: `方案 ${index + 1}`,
          title: asText(plan.direction) || asText(plan.templateId) || `方向 ${index + 1}`,
          copy: asText(plan.rationale) || '按切入点自动匹配模板',
        })),
      };
    }
    case 'generate':
      return {
        ...base,
        title: running ? '正在撰写脚本方案' : `已生成 ${payload.generated ?? 0} 条脚本`,
        items: [
          { label: '生成进度', title: `${payload.generated ?? task.succeededCount} / ${payload.requested ?? task.requestedCount} 条`, copy: '单条失败不阻断其余方案' },
          { label: '事实来源', title: '全部来自卖点库', copy: '不凭空增加功效' },
        ],
      };
    case 'validate':
      return {
        ...base,
        title: running ? '正在做完成检查' : `${payload.passed ?? 0} 条脚本通过基础校验`,
        items: [
          { label: '时长检查', title: `${payload.passed ?? '-'} 条符合目标预算`, copy: `目标 ${task.inputSnapshot.targetDurationSec ?? '-'} 秒` },
          { label: '生成结果', title: Number(payload.failed) > 0 ? `${payload.failed} 条生成或校验失败` : '全部方案通过校验', copy: Number(payload.failed) > 0 ? '具体原因见下方失败说明，已保存方案可以使用' : '已检查事实引用、正文与方案差异' },
        ],
      };
    default:
      return { ...base, title: STAGE_LABELS[stage.stage] || stage.stage, items: [] };
  }
}

// 活动日志：从阶段时间戳推导最近几条真实事件，最新在前。
function activityLines(stages: StageView[]): Array<{ time: string; text: string }> {
  const lines: Array<{ time: string; text: string; at: number }> = [];
  for (const stage of stages) {
    const name = STAGE_LABELS[stage.stage] || stage.stage;
    if (stage.startedAt) {
      lines.push({ time: timeLabel(stage.startedAt), text: `开始：${name}`, at: new Date(stage.startedAt).getTime() });
    }
    if (stage.finishedAt) {
      const elapsed = formatElapsed(elapsedSeconds(stage.startedAt, stage.finishedAt, 0));
      const result = stage.status === 'failed' ? '未通过' : '完成';
      lines.push({ time: timeLabel(stage.finishedAt), text: `${result}：${name}${elapsed ? ` · 用时 ${elapsed}` : ''}`, at: new Date(stage.finishedAt).getTime() + 0.5 });
    }
  }
  return lines.sort((a, b) => b.at - a.at).slice(0, 4).map(({ time, text }) => ({ time, text }));
}

export default function ScriptStudioPanel({ projectId, active = true, hideTechnicalDetails = false, onGoStep }: Props) {
  const cache = useTeamViewConfigCache();
  const sessionModelVersion = cache?.modelVersion();
  const [initialTask, publishTask] = useTeamStepPreview<ScriptStudioTaskSnapshot | null>(projectId, 'script-task');
  const [initialWorkspace, publishWorkspace] = useTeamStepPreview<ScriptWorkspaceProjection>(projectId, 'script-workspace');
  const publishTaskRef = useRef(publishTask);
  const restoredTask = initialWorkspace?.tasks[0] ?? initialTask ?? null;
  const restoredTaskStatus = restoredTask?.status;
  const [taskVerified, setTaskVerified] = useState(!restoredTask);
  const [step, setStep] = useState<1 | 2 | 3>(restoredTask
    ? ['succeeded', 'partial'].includes(restoredTaskStatus ?? '') && restoredTask?.inputSnapshot?.extractOnly !== true ? 3
      : !['queued', 'running'].includes(restoredTaskStatus ?? '') ? 1 : 2
    : 1);
  const [showResultDetails, setShowResultDetails] = useState(() => step !== 3 || !initialWorkspace);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [sourceMode, setSourceMode] = useState<'upload' | 'directory'>('upload');
  const [directoryPath, setDirectoryPath] = useState('');
  const [importedDirectory, setImportedDirectory] = useState('');
  const analyzeInFlight = useRef(false);
  const pendingDirectory = sourceMode === 'directory' && (!importedDirectory || directoryPath.trim() !== importedDirectory);
  const [libraryReady, setLibraryReady] = useState(Boolean(initialWorkspace?.library));
  const [libraryRevisionId, setLibraryRevisionId] = useState(initialWorkspace?.library?.id ?? '');
  const [scripts, setScripts] = useState<ScriptView[]>(() => initialWorkspace?.scripts ?? []);
  const [task, setTask] = useState<ScriptStudioTaskSnapshot | null>(() => restoredTask);
  const [recentTasks, setRecentTasks] = useState<ScriptStudioTaskSnapshot[]>(() => (
    initialWorkspace?.tasks ?? (initialTask ? [initialTask] : [])
  ));
  const [productionMode, setProductionMode] = useState<ScriptProductionMode>('template_rewrite');
  const [regenerateMode, setRegenerateMode] = useState<ScriptProductionMode>('standard');
  const [targetDurationSec, setTargetDurationSec] = useState(15);
  const [requestedCount, setRequestedCount] = useState(3);
  /** 爆文模板改写：勾选的模板条目 ID（选择顺序即生成顺序；数量=勾选数）。 */
  const [templateEntryIds, setTemplateEntryIds] = useState<string[]>([]);
  /** 合计条数上限沿用现有 6 条规则（`TemplateRewritePicker` 内部同一份纯函数）。 */
  const templateSelection = useMemo(() => describeTemplateSelection(templateEntryIds), [templateEntryIds]);
  const [templateSwitchScript, setTemplateSwitchScript] = useState<{ scriptId: string; targetDurationSec: number } | null>(null);
  /** 「再生成一组」本次专用参数:与第 1 页表单不共享隐式状态,切换结果组时按 inputSnapshot 初始化一次。 */
  const [regenerateDuration, setRegenerateDuration] = useState(15);
  const [regenerateCount, setRegenerateCount] = useState(3);
  /** 上一动作结果不确定(5xx/断连)时保留 action,按钮呈现「重试本次提交」。 */
  const [regeneratePending, setRegeneratePending] = useState(false);
  /** 不可变的再生成 action:requestKey + 完整 POST body,重试原样复用,不从最新表单重建。 */
  const pendingRegenerationRef = useRef<{ requestKey: string; body: Record<string, unknown> } | null>(null);
  /** 同步 in-flight guard:极速双击最多发一次 fetch。 */
  const inFlightRegenerationRef = useRef(false);
  const lastRegenerateSourceTaskIdRef = useRef<string | null>(null);
  const [creativeBrief, setCreativeBrief] = useState('');
  const [providers, setProviders] = useState<ScriptProviderView[]>([]);
  const [providerId, setProviderId] = useState('');
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<string[]>([]);
  const [historyFor, setHistoryFor] = useState('');
  const [historyRevisions, setHistoryRevisions] = useState<RevisionView[]>([]);
  const [libraryOpen, setLibraryOpen] = useState(false);
  /** 08 号票（V11）：卖点库**默认收起**，点「展开卖点」才逐个排除。 */
  const [libraryExpanded, setLibraryExpanded] = useState(false);
  const [libraryDetailsMounted, setLibraryDetailsMounted] = useState(false);
  const [organizingLibrary, setOrganizingLibrary] = useState(false);
  const organizeInFlight = useRef(false);
  const [libraryRevision, setLibraryRevision] = useState<LibraryRevisionViewLite | null>(
    () => initialWorkspace?.library ?? null,
  );
  const [dragOver, setDragOver] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const loadedProjectRef = useRef<string | null>(null);
  const loadedTaskProgress = useRef<{ taskId: string; succeededCount: number } | null>(null);
  const loadedProviderVersion = useRef('');
  const workspaceLoaded = useRef(Boolean(initialWorkspace));
  const publishedWorkspace = useRef(initialWorkspace);

  useLayoutEffect(() => { publishTaskRef.current = publishTask; }, [publishTask]);

  useEffect(() => {
    if (!active || step !== 3 || showResultDetails) return;
    return afterStepPaint(() => startTransition(() => setShowResultDetails(true)));
  }, [active, showResultDetails, step]);

  const updateTask = useCallback((next: ScriptStudioTaskSnapshot | null) => {
    setTask(next);
    if (next) {
      setRecentTasks((current) => {
        const index = current.findIndex((item) => item.id === next.id);
        if (index < 0) return [next, ...current].slice(0, 10);
        return current.map((item, itemIndex) => itemIndex === index ? next : item);
      });
    }
  }, []);

  const loadProviders = useCallback(async (signal: AbortSignal) => {
    let data: ScriptProviderView[];
    try {
      data = await readTeamModels<ScriptProviderView>(cache, 'script', signal);
    } catch {
      if (signal.aborted) return;
      setError('无法读取脚本模型配置，请稍后重试');
      return;
    }
    if (signal.aborted) return;
    const next = data as ScriptProviderView[];
    const available = next.filter((provider) => provider.configured && provider.supportsVision);
    setProviders(next);
    setProviderId((current) => {
      if (available.some((provider) => provider.id === current)) return current;
      return initialPanelProviderId(available, projectId, (key) => localStorage.getItem(key));
    });
    loadedProviderVersion.current = `${cache?.modelVersion() ?? 'local'}`;
  }, [cache, projectId]);

  const loadScripts = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(`/api/projects/${projectId}/script-studio/scripts?limit=100`, { signal });
    const data = await response.json().catch(() => ({ scripts: [] }));
    if (signal?.aborted) return;
    setScripts(Array.isArray(data.scripts) ? data.scripts as ScriptView[] : []);
  }, [projectId]);

  const loadLibrary = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(`/api/projects/${projectId}/script-studio/library`, { signal });
    const data = await response.json().catch(() => ({ current: null }));
    if (signal?.aborted) return;
    setLibraryReady(Boolean(data.current));
    setLibraryRevisionId(data.current?.id || '');
    setLibraryRevision(data.current || null);
  }, [projectId]);

  const applyTaskList = useCallback((tasks: ScriptStudioTaskSnapshot[], verified = true) => {
    const publish = publishTaskRef.current;
    const latest = tasks[0];
    setRecentTasks(tasks);
    setTaskVerified(verified);
    publish(latest ? scriptTaskPreview(latest) : null);
    if (latest && ['queued', 'running'].includes(latest.status)) {
      setTask(latest);
      setStep(2);
    } else if (latest && ['succeeded', 'partial'].includes(latest.status)) {
      if (latest.inputSnapshot?.extractOnly === true) {
        setTask(null);
        setStep(1);
        return;
      }
      setTask(latest);
      setStep(3);
    } else if (latest?.status === 'failed') {
      setTask(latest);
      setError(latest.inputSnapshot.extractOnly === true ? '' : scriptTaskFailureMessage(latest));
      setStep(2);
    } else if (latest?.status === 'cancelled') {
      setTask(latest);
      setStep(2);
    } else {
      setTask(null);
      setStep(1);
    }
  }, []);

  const organizeLibrary = async () => {
    if (!libraryRevision || organizeInFlight.current) return;
    organizeInFlight.current = true;
    setOrganizingLibrary(true);
    setError('');
    setNotice('正在把相关细节整理成完整的卖点＋详解，完成后保存为新版本…');
    try {
      const response = await fetch(`/api/projects/${projectId}/script-studio/library/organize`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseRevisionId: libraryRevision.id, providerId }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || data.error || '整理未完成，请刷新卖点库后重试');
      await loadLibrary();
      setLibraryOpen(false);
      setNotice('已保存整理后的卖点＋详解。下一次生成使用新版本，已有脚本保持原版本。');
    } catch (error) {
      setNotice('');
      setError(error instanceof Error ? error.message : '卖点整理失败');
      await loadLibrary();
    } finally {
      organizeInFlight.current = false;
      setOrganizingLibrary(false);
    }
  };

  const taskRunning = Boolean(task && ['queued', 'running'].includes(task.status));
  const pollingTaskId = taskRunning && taskVerified ? task?.id : undefined;
  useEffect(() => {
    if (!active || !pollingTaskId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let loadedCount = loadedTaskProgress.current?.taskId === pollingTaskId
      ? loadedTaskProgress.current.succeededCount
      : 0;
    let polling = false;
    const refresh = async () => {
      if (polling || signal.aborted) return;
      const publish = publishTaskRef.current;
      polling = true;
      try {
        const response = await fetch(`/api/projects/${projectId}/script-studio/tasks/${pollingTaskId}`, { cache: 'no-store', signal });
        const data = await response.json().catch(() => ({}));
        const next = data.task as ScriptStudioTaskSnapshot | undefined;
        if (signal.aborted || !next) return;
        const finished = ['succeeded', 'partial'].includes(next.status);
        const hasNewScripts = next.succeededCount > loadedCount;
        if (finished || hasNewScripts) {
          await Promise.allSettled([loadScripts(signal), loadLibrary(signal)]);
          if (signal.aborted) return;
          if (hasNewScripts && loadedCount === 0) setStep(3);
          loadedCount = next.succeededCount;
          loadedTaskProgress.current = { taskId: pollingTaskId, succeededCount: loadedCount };
        }
        updateTask(next);
        publish(scriptTaskPreview(next));
        if (finished) {
          if (next.inputSnapshot?.extractOnly === true) {
            // 仅提取卖点库的前置任务：建库后进入第 2 步挑选爆文模板。
            setStep(2);
            setNotice(next.stages.some(hasLibraryRevisionReceipt)
              ? '卖点库已就绪，请在下方挑选爆文模板并选择每个模板生成几条'
              : extractionResultMessage(next.stages));
          } else {
            setStep(3);
          }
        } else if (next.status === 'failed') {
          setError(next.inputSnapshot.extractOnly === true ? '' : scriptTaskFailureMessage(next));
        } else if (next.status === 'cancelled') {
          setNotice('任务已停止；已保存的脚本仍可使用');
          window.setTimeout(() => setNotice(''), 3000);
        }
      } catch {
        // 网络抖动时继续轮询，不打断任务。
      } finally {
        polling = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 1200);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [active, pollingTaskId, projectId, loadScripts, loadLibrary, updateTask]);

  const loadWorkspace = useCallback(async (signal: AbortSignal) => {
    const response = await fetch(`/api/projects/${projectId}/script-studio/workspace`, { signal });
    const data = await response.json().catch(() => null) as ScriptWorkspaceProjection | null;
    if (signal.aborted || !response.ok || !data) return;
    startTransition(() => {
      setScripts(Array.isArray(data.scripts) ? data.scripts : []);
      setLibraryReady(Boolean(data.library));
      setLibraryRevisionId(data.library?.id || '');
      setLibraryRevision(data.library || null);
      applyTaskList(Array.isArray(data.tasks) ? data.tasks : []);
    });
    workspaceLoaded.current = true;
  }, [applyTaskList, projectId]);

  const advanceStartedTask = useCallback(async (nextTask: ScriptStudioTaskSnapshot | null | undefined) => {
    if (nextTask && ['succeeded', 'partial'].includes(nextTask.status)
      && nextTask.inputSnapshot?.extractOnly !== true) {
      await Promise.allSettled([loadScripts(), loadLibrary()]);
      setStep(3);
      return;
    }
    setStep(2);
  }, [loadLibrary, loadScripts]);

  useEffect(() => {
    if (!workspaceLoaded.current) return;
    const previous = publishedWorkspace.current;
    if (previous?.scripts === scripts && previous.library === libraryRevision && previous.tasks === recentTasks) return;
    const projection = { scripts, library: libraryRevision, tasks: recentTasks };
    if (publishWorkspace(projection)) publishedWorkspace.current = projection;
  }, [libraryRevision, publishWorkspace, recentTasks, scripts]);

  useEffect(() => {
    if (!active) return;
    const version = cache ? String(sessionModelVersion) : 'local';
    if (loadedProviderVersion.current === version) return;
    const controller = new AbortController();
    const refresh = () => { void loadProviders(controller.signal); };
    const cancelPaintTask = workspaceLoaded.current ? afterStepPaint(refresh) : undefined;
    if (!cancelPaintTask) refresh();
    return () => { cancelPaintTask?.(); controller.abort(); };
  }, [active, cache, loadProviders, sessionModelVersion]);

  useEffect(() => {
    if (!active || loadedProjectRef.current === projectId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const refresh = () => {
      void loadWorkspace(signal).then(() => {
        if (!signal.aborted) loadedProjectRef.current = projectId;
      }).catch(() => undefined);
    };
    const cancelPaintTask = workspaceLoaded.current ? afterStepPaint(refresh) : undefined;
    if (!cancelPaintTask) refresh();
    return () => { cancelPaintTask?.(); controller.abort(); };
  }, [active, loadWorkspace, projectId]);

  // 过程页总已用时长的秒级走表；任务终态后停止。
  useEffect(() => {
    if (!active || (step !== 2 && step !== 3) || !taskRunning) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, step, taskRunning]);

  const upload = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const form = new FormData();
      Array.from(files).forEach((file) => form.append('files', file));
      form.append('role', 'input');
      form.append('projectId', projectId);
      form.append('usage', 'detail_page');
      form.append('preprocessEnabled', 'false');
      form.append('targetMaxSide', '4096');
      form.append('jpegQuality', '88');
      const response = await uploadImages(form);
      const data = await response.json().catch(() => ({ files: [] }));
      if (!response.ok) {
        setError(data.error || '上传失败');
        return;
      }
      const uploaded = Array.isArray(data.files)
        ? (data.files as Array<{ id: string; filename: string; imageUrl?: string; role?: string; usage?: string }>).map((file) => ({
            id: file.id,
            filename: file.filename,
            imageUrl: file.imageUrl,
            role: file.role || 'input',
            usage: file.usage || 'detail_page',
          }))
        : [];
      setAssets((current) => [...current, ...uploaded]);
      setImportedDirectory('');
      setLibraryReady(false);
      setError('');
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : '上传失败');
    } finally {
      setUploading(false);
    }
  }, [projectId]);

  const deleteAsset = useCallback(async (assetId: string) => {
    try {
      const response = await fetch(`/api/images/${assetId}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('删除失败');
      setAssets((current) => current.filter((asset) => asset.id !== assetId));
      setLibraryReady(false);
    } catch {
      setError('删除图片失败，请稍后重试');
    }
  }, []);

  /** 提交生成任务。F2：接收完整显式参数，不再从闭包读取关键字段；显式 requestKey 仅再生成使用。 */
  const startTask = useCallback(async (request: {
    sourceSetId: string | null;
    libraryRevisionId: string | null;
    targetDurationSec: number;
    requestedCount: number;
    creativeBrief: string;
    productionMode?: ScriptProductionMode;
    providerId: string;
    requestKey?: string;
    templateEntryIds?: string[];
    /** 仅提取卖点库（爆文模板改写前置）：任务在保存卖点库后即完成，不生成脚本。 */
    extractOnly?: boolean;
  }): Promise<boolean> => {
    if (!request.providerId) {
      setError('请先选择一个已配置且支持图片读取的脚本模型');
      return false;
    }
    setSubmitting(true);
    setError('');
    try {
      const response = await fetch(`/api/projects/${projectId}/script-studio/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceSetId: request.sourceSetId,
          libraryRevisionId: request.libraryRevisionId,
          targetDurationSec: request.targetDurationSec,
          requestedCount: request.requestedCount,
          creativeBrief: request.creativeBrief,
          productionMode: request.productionMode,
          providerId: request.providerId,
          ...(request.requestKey ? { requestKey: request.requestKey } : {}),
          ...(request.templateEntryIds?.length ? { templateEntryIds: request.templateEntryIds } : {}),
          ...(request.extractOnly ? { extractOnly: true } : {}),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.message || data.error || `HTTP ${response.status}`);
        return false;
      }
      const nextTask = data.task as ScriptStudioTaskSnapshot;
      updateTask(nextTask);
      await advanceStartedTask(nextTask);
      setNotice(data.schedulerEnabled ? '' : '任务已创建；真实供应商调用尚未授权，需启用调度器后执行');
      return true;
    } catch (err) {
      setError(String(err));
      return false;
    } finally {
      setSubmitting(false);
    }
  }, [advanceStartedTask, projectId, updateTask]);

  /** 切换到一个新结果组时，把「再生成一组」的条数/秒数控件按该任务 inputSnapshot 初始化一次。 */
  useEffect(() => {
    if (!taskVerified || !task) return;
    if (task.id === lastRegenerateSourceTaskIdRef.current) return;
    lastRegenerateSourceTaskIdRef.current = task.id;
    const snapshot = task.inputSnapshot || {};
    const count = typeof snapshot.requestedCount === 'number' ? snapshot.requestedCount : 3;
    const duration = typeof snapshot.targetDurationSec === 'number' ? snapshot.targetDurationSec : 15;
    // 延迟到宏任务执行,避免 effect 内同步 setState 触发级联渲染。
    const timer = window.setTimeout(() => {
      setRegenerateMode(snapshot.productionMode === 'template_rewrite' ? 'template_rewrite' : snapshot.productionMode === 'pain_solving_15s' ? 'pain_solving_15s' : 'standard');
      if (Number.isInteger(count) && count >= 1 && count <= 6) setRegenerateCount(count);
      if (SCRIPT_TARGET_DURATION_OPTIONS.includes(duration as (typeof SCRIPT_TARGET_DURATION_OPTIONS)[number])) setRegenerateDuration(duration);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [task, taskVerified]);

  /** 发送不可变的再生成 action。202 明确成功或 4xx 明确拒绝后清 action；5xx/断连保留供重试。 */
  const runRegenerateAction = useCallback(async (action: { requestKey: string; body: Record<string, unknown> }) => {
    if (inFlightRegenerationRef.current) return;
    inFlightRegenerationRef.current = true;
    setSubmitting(true);
    setError('');
    try {
      const response = await fetch(`/api/projects/${projectId}/script-studio/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action.body),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && response.status === 202) {
        const nextTask = data.task as ScriptStudioTaskSnapshot;
        updateTask(nextTask);
        await advanceStartedTask(nextTask);
        setNotice(data.schedulerEnabled ? '' : '任务已创建；真实供应商调用尚未授权，需启用调度器后执行');
        pendingRegenerationRef.current = null;
        setRegeneratePending(false);
        return;
      }
      if (response.status >= 400 && response.status < 500) {
        // 明确不可重试的业务拒绝（例如参数型 4xx）：清理 action。
        setError(data.message || data.error || `HTTP ${response.status}`);
        pendingRegenerationRef.current = null;
        setRegeneratePending(false);
        return;
      }
      // 5xx / 未知结果：保留 action，按钮呈现「重试本次提交」，不得从最新表单重建 body。
      setError(data.message || data.error || `提交失败（${response.status}），可点击「重试本次提交」`);
    } catch (err) {
      setError(`提交失败：${String(err)}，可点击「重试本次提交」`);
    } finally {
      inFlightRegenerationRef.current = false;
      setSubmitting(false);
    }
  }, [advanceStartedTask, projectId, updateTask]);

  const handleAnalyze = useCallback(async () => {
    if (analyzeInFlight.current) return;
    analyzeInFlight.current = true;
    try {
    setError('');
    if (!providerId) {
      setError('请先选择一个已配置且支持图片读取的脚本模型');
      return;
    }
    let analysisAssets = assets;
    let reuseLibrary = libraryReady;
    if (pendingDirectory) {
      if (!directoryPath.trim()) { setError('请填写裁切图文件夹路径'); return; }
      setUploading(true);
      const response = await fetch(`/api/projects/${projectId}/script-studio/import-directory`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ directoryPath }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || data.error || '读取文件夹失败');
      analysisAssets = data.files as Asset[];
      // 文件夹作为本次完整输入，避免与上一次详情页重复或混入其他产品。
      setAssets(analysisAssets);
      setImportedDirectory(directoryPath.trim());
      setLibraryReady(false);
      reuseLibrary = false;
      setNotice(`已按文件名顺序导入 ${analysisAssets.length} 张图片，正在创建分析任务`);
      setUploading(false);
    }
    if (productionMode === 'template_rewrite') {
      if (reuseLibrary) {
        // 第 2 步提交：复用当前卖点库，按勾选爆文模板（同一模板可多条变体）生成。
        if (!pendingRegenerationRef.current && templateEntryIds.length === 0) {
          setError('爆文模板改写需要先勾选爆文模板并选择生成条数');
          return;
        }
        if (!pendingRegenerationRef.current) {
          const requestKey = `regenerate-group:${crypto.randomUUID()}`;
          pendingRegenerationRef.current = { requestKey, body: {
            sourceSetId: null,
            libraryRevisionId,
            targetDurationSec,
            requestedCount: templateEntryIds.length,
            creativeBrief,
            productionMode,
            providerId,
            templateEntryIds: [...templateEntryIds],
            requestKey,
          } };
          setRegeneratePending(true);
        }
        await runRegenerateAction(pendingRegenerationRef.current);
        return;
      }
      // 第 1 步提交：还没有卖点库时先只跑提取建库，完成后进入第 2 步挑选爆文模板。
      if (analysisAssets.length === 0) {
        setError('请先上传至少一张详情页图片');
        return;
      }
      const extractResponse = await fetch(`/api/projects/${projectId}/script-studio/source-sets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageAssetIds: analysisAssets.map((asset) => asset.id) }),
      });
      const extractData = await extractResponse.json().catch(() => ({}));
      if (!extractResponse.ok) {
        setError(extractData.message || extractData.error || '创建详情页来源失败');
        return;
      }
      await startTask({
        sourceSetId: extractData.sourceSetId as string,
        libraryRevisionId: null,
        targetDurationSec,
        requestedCount: 1,
        creativeBrief,
        productionMode: 'standard',
        providerId,
        extractOnly: true,
      });
      return;
    }
    if (analysisAssets.length === 0 && !reuseLibrary) {
      setError('请先上传至少一张详情页图片，或先准备好可复用的卖点库');
      return;
    }
    if (analysisAssets.length === 0 && reuseLibrary) {
      await startTask({
        sourceSetId: null,
        libraryRevisionId: null,
        targetDurationSec,
        requestedCount,
        creativeBrief,
        productionMode,
        providerId,
      });
      return;
    }
    const response = await fetch(`/api/projects/${projectId}/script-studio/source-sets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageAssetIds: analysisAssets.map((asset) => asset.id) }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      setError(data.message || data.error || '创建详情页来源失败');
      return;
    }
    await startTask({
      sourceSetId: data.sourceSetId as string,
      libraryRevisionId: null,
      targetDurationSec,
      requestedCount,
      creativeBrief,
      productionMode,
      providerId,
    });
    } catch (error) {
      setError(error instanceof Error ? error.message : '分析提交失败，请重试');
    } finally {
      setUploading(false);
      analyzeInFlight.current = false;
    }
  }, [assets, libraryReady, projectId, targetDurationSec, requestedCount, creativeBrief, productionMode, providerId, startTask, runRegenerateAction, libraryRevisionId, templateEntryIds, pendingDirectory, directoryPath]);

  const switchRevision = useCallback(async (scriptId: string, revisionId: string) => {
    await fetch(`/api/projects/${projectId}/script-studio/scripts/${scriptId}/current`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revisionId }),
    });
    await loadScripts();
    setHistoryFor('');
    setHistoryRevisions([]);
    setNotice('已切换，该版本现在就是当前版本');
    window.setTimeout(() => setNotice(''), 2000);
  }, [projectId, loadScripts]);

  const copyScript = useCallback(async (content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setNotice('已复制完整脚本');
      window.setTimeout(() => setNotice(''), 1600);
    } catch {
      setNotice('复制失败，请手动选择文本');
      window.setTimeout(() => setNotice(''), 1600);
    }
  }, []);

  const loadHistory = useCallback(async (scriptId: string) => {
    setHistoryFor(scriptId);
    const response = await fetch(`/api/projects/${projectId}/script-studio/scripts/${scriptId}/revisions?limit=100`);
    const data = await response.json().catch(() => ({ revisions: [] }));
    setHistoryRevisions(Array.isArray(data.revisions) ? data.revisions as RevisionView[] : []);
  }, [projectId]);

  const regenerateOne = useCallback(async (scriptId: string) => {
    setError('');
    if (!providerId) {
      setError('请先选择一个已配置且支持图片读取的脚本模型');
      return;
    }
    try {
      const response = await fetch(`/api/projects/${projectId}/script-studio/scripts/${scriptId}/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.message || data.error || '再生成失败');
        return;
      }
      const nextTask = data.task as ScriptStudioTaskSnapshot;
      updateTask(nextTask);
      await advanceStartedTask(nextTask);
    } catch (err) {
      setError(String(err));
    }
  }, [advanceStartedTask, projectId, providerId, updateTask]);

  // 「换一个框架/钩子」：排除当前组合后创建新任务，新推荐进入任务快照（方案 §2.7）。
  const switchRecommendation = useCallback(async (script: ScriptView, content: ScriptStudioScriptContent | null) => {
    setError('');
    if (!libraryRevisionId) {
      setError('当前项目没有可复用的卖点库');
      return;
    }
    if (content?.productionMode === 'template_rewrite' || content?.templateRewrite) {
      setTemplateSwitchScript({
        scriptId: script.id,
        targetDurationSec: script.currentRevision?.targetDurationSec || content?.targetDurationSec || 15,
      });
      return;
    }
    if (!providerId) {
      setError('请先选择一个已配置且支持图片读取的脚本模型');
      return;
    }
    const recommendation = content?.recommendation;
    const exclusions = {
      ...(recommendation?.framework?.stableKey ? { frameworkKeys: [recommendation.framework.stableKey] } : {}),
      ...(recommendation?.copyHook?.stableKey ? { copyHookKeys: [recommendation.copyHook.stableKey] } : {}),
      ...(recommendation?.visualHook?.stableKey ? { visualHookKeys: [recommendation.visualHook.stableKey] } : {}),
    };
    // 稳定幂等键：由脚本 + 排除列表派生，断线重试同一次「换一个」只创建一个任务；
    // 排除当前组合变化（点出新组合）后自然得到新 key，与「再生成」的 key/body 语义一致。
    const exclusionIdentity = JSON.stringify({
      frameworkKeys: (exclusions.frameworkKeys ?? []).sort(),
      copyHookKeys: (exclusions.copyHookKeys ?? []).sort(),
      visualHookKeys: (exclusions.visualHookKeys ?? []).sort(),
    });
    const requestKey = `switch-recommendation:${script.id}:${exclusionIdentity}`;
    try {
      const response = await fetch(`/api/projects/${projectId}/script-studio/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          libraryRevisionId,
          targetScriptId: script.id,
          targetDurationSec: script.currentRevision?.targetDurationSec || content?.targetDurationSec || 15,
          requestedCount: 1,
          providerId,
          requestKey,
          ...(Object.keys(exclusions).length > 0 ? { exclusions } : {}),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.message || data.error || '换一个框架/钩子失败');
        return;
      }
      const nextTask = data.task as ScriptStudioTaskSnapshot;
      updateTask(nextTask);
      await advanceStartedTask(nextTask);
    } catch (err) {
      setError(String(err));
    }
  }, [advanceStartedTask, projectId, libraryRevisionId, providerId, updateTask]);

  const retryTask = useCallback(async () => {
    if (!task) return;
    setError('');
    try {
      const response = await fetch(`/api/projects/${projectId}/script-studio/tasks/${task.id}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.message || data.error || '补跑失败');
        return;
      }
      const nextTask = data.task as ScriptStudioTaskSnapshot;
      updateTask(nextTask);
      await advanceStartedTask(nextTask);
    } catch (err) {
      setError(String(err));
    }
  }, [advanceStartedTask, projectId, task, updateTask]);

  // 仅在用户主动选择复用时退出终态详情。保留历史记录和原任务的停止状态。
  const chooseTemplates = useCallback(() => {
    setTask(current => current?.status === 'cancelled' || current?.status === 'failed' ? null : current);
    setError('');
    setStep(2);
  }, []);

  const regenerateGroup = useCallback(() => {
    if (!libraryRevisionId) {
      setError('当前项目没有可复用的卖点库');
      return;
    }
    if (inFlightRegenerationRef.current) return;
    if (!pendingRegenerationRef.current && regenerateMode === 'template_rewrite') {
      setProductionMode('template_rewrite');
      setTargetDurationSec(regenerateDuration);
      chooseTemplates();
      return;
    }
    if (!providerId) {
      setError('请先选择一个已配置且支持图片读取的脚本模型');
      return;
    }
    // 第一次点击冻结不可变 action：key + 完整 POST body；同一次传输的重试原样复用。
    if (!pendingRegenerationRef.current) {
      const requestKey = `regenerate-group:${crypto.randomUUID()}`;
      pendingRegenerationRef.current = {
        requestKey,
        body: {
          sourceSetId: null,
          libraryRevisionId,
          productionMode: regenerateMode,
          targetDurationSec: regenerateMode === 'pain_solving_15s' ? 15 : regenerateDuration,
          requestedCount: regenerateCount,
          creativeBrief,
          providerId,
          requestKey,
        },
      };
      setRegeneratePending(true);
    }
    void runRegenerateAction(pendingRegenerationRef.current);
  }, [libraryRevisionId, regenerateMode, regenerateDuration, regenerateCount, creativeBrief, providerId, runRegenerateAction, chooseTemplates]);

  const cancelTask = useCallback(async () => {
    if (!task || !['queued', 'running'].includes(task.status)) return;
    try {
      const response = await fetch(`/api/projects/${projectId}/script-studio/tasks/${task.id}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.message || data.error || '停止任务失败');
        return;
      }
      if (data.task) updateTask(data.task as ScriptStudioTaskSnapshot);
      setNotice('正在停止任务…');
      window.setTimeout(() => setNotice(''), 2000);
    } catch (err) {
      setError(String(err));
    }
  }, [projectId, task, updateTask]);

  const stepTo = useCallback((next: 1 | 2 | 3) => {
    // 爆文模板改写的第 2 步是挑选爆文模板：卖点库就绪即可进入，不要求已有任务。
    if (next === 2 && !task && !submitting && !(productionMode === 'template_rewrite' && libraryReady)) return;
    if (next === 3 && !scripts.length) return;
    setStep(next);
  }, [task, submitting, scripts.length, productionMode, libraryReady]);

  const currentScripts = useMemo(() => scripts.map((script) => {
    const revision = script.currentRevision;
    return { script, content: revision ? parseContent(revision.contentJson) : null };
  }), [scripts]);

  const availableProviders = useMemo(
    () => providers.filter((provider) => provider.configured && provider.supportsVision),
    [providers],
  );
  const selectedProvider = useMemo(
    () => availableProviders.find((provider) => provider.id === providerId) ?? null,
    [availableProviders, providerId],
  );

  const providerScopeHint = !hideTechnicalDetails && selectedProvider
    ? `（${selectedProvider.executionScope === 'company' ? '需要公司内网，并经本机 LiteLLM' : '外部直连'}）`
    : '';
  const noProviderHint = hideTechnicalDetails
    ? '当前暂无可用脚本模型，请联系管理员配置'
    : '请先在设置中配置一个支持图片读取的脚本模型';

  const changeProvider = useCallback((nextProviderId: string) => {
    setProviderId(nextProviderId);
    try {
      localStorage.setItem(providerStorageKey(projectId), nextProviderId);
    } catch {
      // 隐私模式下不持久化选择。
    }
  }, [projectId]);

  const toggleCollapsed = useCallback((scriptId: string) => {
    setCollapsedIds((current) => (
      current.includes(scriptId) ? current.filter((id) => id !== scriptId) : [...current, scriptId]
    ));
  }, []);

  // 与服务端 fail closed 一致：证据未通过核验的卖点不计入「有效卖点」。
  const usablePoints = useMemo(() => (
    libraryDetailsMounted && libraryRevision
      ? libraryRevision.sellingPoints.filter((point) => point.usable === 1 && point.disabledByUser !== 1 && point.evidenceGate !== 'failed')
      : []
  ), [libraryDetailsMounted, libraryRevision]);
  // 桌面缓存结果首帧只给收起的卖点库留出原高度；窄屏的展开按钮首帧就可用。
  const reserveLibrarySpace = libraryRevision && step === 3 && !showResultDetails && !libraryDetailsMounted
    && typeof window !== 'undefined' && window.matchMedia('(min-width: 64rem)').matches;
  /** 08 号票：卖点库默认收起、默认全选；副标题如实写「默认全选」或「排除 N 个」。 */
  const sellingPointSummary = useMemo(
    () => libraryRevision && !reserveLibrarySpace ? summarizeSellingPoints(libraryRevision.sellingPoints) : null,
    [libraryRevision, reserveLibrarySpace],
  );

  const historyScript = useMemo(() => (
    currentScripts.find(({ script }) => script.id === historyFor) || null
  ), [currentScripts, historyFor]);

  // 过程页派生数据（skipped 阶段——如未配置提炼器——也算走完，进度不悬空）。
  const doneStageCount = task ? task.stages.filter((stage) => stage.status === 'succeeded' || stage.status === 'skipped').length : 0;
  // 仅提取卖点库的前置任务包含核验与组织，在保存后完成，共 6 个阶段。
  const extractOnlyTask = task?.inputSnapshot?.extractOnly === true;
  const stageTotal = task ? (extractOnlyTask ? 6 : (MODE_STAGE_TOTAL[task.mode] || Math.max(task.stages.length, 1))) : 1;
  const currentStageView = task
    ? ((taskRunning
        ? task.stages.find((stage) => stage.status === 'running')
        : task.stages.find((stage) => stage.status === 'failed'))
      || task.stages[task.stages.length - 1])
    : undefined;
  const artifact = task ? stageArtifact(currentStageView, task) : null;
  const canChooseTemplates = productionMode === 'template_rewrite' && libraryReady && !taskRunning && task?.status !== 'failed' && task?.status !== 'cancelled';
  const failureMessage = task?.status === 'failed' ? scriptTaskFailureMessage(task) : '';
  const taskStart = task?.stages[0]?.startedAt || task?.startedAt || null;
  const lastFinished = task ? [...task.stages].reverse().find((stage) => stage.finishedAt)?.finishedAt : null;
  const taskEnd = taskRunning ? null : (lastFinished || task?.updatedAt || null);
  const totalElapsed = task ? elapsedSeconds(taskStart, taskEnd, nowMs) : 0;

  const libraryPanel = reserveLibrarySpace ? (
    <div aria-hidden="true" className="box-content h-[44px] rounded-[18px] border border-hairline p-4" />
  ) : libraryRevision && sellingPointSummary && (
              <section
                className="rounded-[18px] border border-hairline p-4"
                data-testid="selling-point-library"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="flex items-center gap-2 text-base font-semibold">
                      <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-ok-tint text-xs text-ok">✓</span>
                      产品卖点库
                    </h3>
                    <p className="mt-1 text-xs text-ink-secondary" data-testid="selling-point-summary">
                      {sellingPointSummary.selected} 个有效卖点
                      {sellingPointSummary.excluded > 0 ? `，排除 ${sellingPointSummary.excluded} 个` : '，默认全选'}
                      {' · '}V{libraryRevision.revisionNumber} · 已保存
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary btn-sm shrink-0"
                    aria-expanded={libraryExpanded}
                    aria-controls={`selling-point-library-${projectId}`}
                    onClick={() => {
                      setLibraryDetailsMounted(true);
                      setLibraryExpanded((current) => !current);
                    }}
                  >
                    {libraryExpanded ? '收起卖点' : '展开卖点'}
                  </button>
                </div>
                <div id={`selling-point-library-${projectId}`} hidden={!libraryExpanded}>
                {libraryDetailsMounted && <>
                  <p className="mt-3 text-xs text-ink-secondary">卖点库默认全选：没被排除的可用卖点都会进脚本。展开后可查看支撑事实，也能逐个排除或重新保留。</p>
                  <div className="my-3 flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-ok-tint px-2.5 py-1 text-[0.68rem] font-semibold text-ok">✓ 已保存 · 可无限复用</span>
                    <button type="button" onClick={() => void organizeLibrary()} disabled={organizingLibrary || taskRunning || !providerId} className="btn-secondary btn-sm">{organizingLibrary ? '正在整理卖点…' : '重新整理卖点'}</button>
                    <button type="button" disabled={organizingLibrary} onClick={() => setLibraryOpen((current) => !current)} className="btn-secondary btn-sm">{libraryOpen ? '收起选择' : '选择 / 排除卖点'}</button>
                  </div>
                <div className="grid gap-4 md:grid-cols-[180px_minmax(0,1fr)]">
                  <div className="rounded-[14px] border border-hairline bg-surface-subtle p-3.5">
                    <div className="text-sm font-semibold">{libraryRevision.productName || '未识别商品'}</div>
                    <div className="mt-1 text-[0.68rem] leading-4 text-ink-tertiary">
                      {[libraryRevision.brand, libraryRevision.category].map((item) => item?.trim()).filter(Boolean).join(' · ') || '详情页素材'}
                      <br />
                      {usablePoints.length} 个有效卖点 · V{libraryRevision.revisionNumber}
                    </div>
                  </div>
                  <div className="space-y-3">
                    {usablePoints.map((point, index) => (
                      <article key={point.id} className="rounded-[14px] border border-hairline bg-surface-subtle p-4" aria-label={`卖点 ${index + 1}：${point.title}`}>
                        <div className="flex items-start gap-2.5">
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent/10 text-xs font-semibold text-accent">{index + 1}</span>
                          <h4 className="text-sm font-semibold leading-5">{point.title}</h4>
                        </div>
                        {point.detailText?.trim() ? (
                          <p className="mt-2 whitespace-pre-line pl-[30px] text-sm leading-7 text-ink-secondary">{point.detailText}</p>
                        ) : (
                          <p className="mt-2 pl-[30px] text-xs text-warn">无详解（模板改写不可用）</p>
                        )}
                        <details className="mt-3 pl-[30px] text-xs text-ink-tertiary">
                          <summary className="cursor-pointer">查看支撑事实与来源</summary>
                          <p className="mt-2 whitespace-pre-line leading-6">{point.factText}</p>
                          <p className="mt-2">{parseEvidenceRefsDisplay(point.evidenceRefsJson)}</p>
                          <SellingPointEvidence projectId={projectId} revisionId={libraryRevision.id} pointId={point.id} />
                        </details>
                      </article>
                    ))}
                  </div>
                </div>
                {libraryOpen && !organizingLibrary && (
                  <div className="mt-4">
                    <LibraryEditor
                      key={libraryRevision.id}
                      projectId={projectId}
                      revision={libraryRevision}
                      onSaved={() => { setLibraryOpen(false); void loadLibrary(); }}
                    />
                  </div>
                )}
                </>}
                </div>
              </section>
            );

  const stepLabels = {
    1: '上传详情页',
    2: productionMode === 'template_rewrite' ? '挑选模板与生成' : 'AI 分析与生成',
    3: '脚本方案',
  };

  return (
    <div className="card min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-hairline px-5 py-3.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <h2 className="flex items-center gap-2 font-semibold text-ink">
            <Icon name="file-text" size={16} />
            详情页智能脚本生成
          </h2>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="脚本生成步骤">
            {([1, 2, 3] as const).map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => stepTo(item)}
                disabled={(item === 2 && !task && !submitting && !(productionMode === 'template_rewrite' && libraryReady)) || (item === 3 && scripts.length === 0)}
                aria-label={`${item} ${stepLabels[item]}`}
                aria-current={step === item ? 'step' : undefined}
                className={`flex min-h-8 items-center gap-1.5 rounded-pill px-2 py-1 text-label font-semibold ${
                  step === item ? 'bg-accent/10 text-accent' : item < step ? 'bg-ok-tint text-ok' : 'bg-surface-subtle text-ink-secondary'
                }`}
              >
                <span aria-hidden="true" className="tnum">{item < step ? <Icon name="check" size={12} /> : item}</span>
                <span>{stepLabels[item]}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs text-ink-secondary">
          <span>任务状态：{task ? ({
            queued: '排队中',
            running: '运行中',
            succeeded: '已完成',
            partial: '部分完成',
            failed: '失败',
            cancelled: '已停止',
          } as Record<string, string>)[task.status] || task.status : '未开始'}</span>
        </div>
      </div>

      <div className="p-5">
        {error && <div className="mb-4 rounded-[18px] border border-warn/30 bg-warn-tint p-4 text-sm" role="alert">{error}</div>}
        {notice && <div className="mb-4 rounded-[18px] border border-ok/30 bg-ok-tint p-4 text-sm">{notice}</div>}
        {step === 1 && (
          <div className="space-y-5">
            <section
              className={`rounded-[18px] border p-4 transition-colors ${dragOver ? 'border-accent bg-accent-tint' : 'border-hairline bg-surface-subtle'}`}
              onDragOver={(event) => { event.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragOver(false);
                if (!uploading && !taskRunning && sourceMode === 'upload') void upload(event.dataTransfer.files);
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                className="hidden"
                onChange={(event) => {
                  const input = event.currentTarget;
                  void upload(input.files).finally(() => { input.value = ''; });
                }}
              />
              <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-base font-semibold">提供素材</h3>
                  <p className="mt-1 text-sm text-ink-secondary">可以一次性放入一张或多张同一商品详情页。</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="tnum rounded-pill bg-group px-2.5 py-1 text-label text-ink-secondary">已添加 {assets.length} 张</span>
                  {assets.length > 0 && sourceMode === 'upload' && (
                    <button type="button" className="btn-primary btn-sm" onClick={() => fileInputRef.current?.click()} disabled={uploading}>
                      {uploading ? '正在上传…' : '继续添加'}
                    </button>
                  )}
                </div>
              </div>
              <div className="mb-4 flex gap-2" role="group" aria-label="素材来源">
                <button type="button" disabled={uploading || submitting || taskRunning} aria-pressed={sourceMode === 'upload'} className={sourceMode === 'upload' ? 'btn-primary btn-sm' : 'btn-secondary btn-sm'} onClick={() => setSourceMode('upload')}>上传详情页图片</button>
                <button type="button" disabled={uploading || submitting || taskRunning} aria-pressed={sourceMode === 'directory'} className={sourceMode === 'directory' ? 'btn-primary btn-sm' : 'btn-secondary btn-sm'} onClick={() => setSourceMode('directory')}>裁切图文件夹</button>
              </div>
              {sourceMode === 'directory' && (
                <div className="mb-4 space-y-2">
                  <label className="label" htmlFor="script-image-directory">裁切图文件夹路径</label>
                  <input id="script-image-directory" className="input-field" value={directoryPath} disabled={uploading || submitting || taskRunning}
                    onChange={(event) => setDirectoryPath(event.target.value)} placeholder="例如 Q:\\产品资料库\\某产品\\裁切图" />
                  <p className="text-xs leading-5 text-ink-tertiary">粘贴本机或网络盘文件夹路径后，点击下方分析。按文件名顺序读取当前文件夹的 JPG / PNG / WebP，最多 200 张，不含子文件夹。请确保属于同一商品。</p>
                  <p className="text-xs text-ink-secondary">{uploading ? '正在读取并导入图片…' : pendingDirectory ? '本次将使用这个文件夹的图片重新分析。' : importedDirectory ? `已导入 ${assets.length} 张图片` : '合适尺寸的裁切图直接识别，长图自动分段。'}</p>
                </div>
              )}
              {assets.length === 0 && sourceMode === 'upload' ? (
                <button
                  data-testid="script-studio-upload-dropzone"
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                  className={`flex min-h-[320px] w-full cursor-pointer flex-col items-center justify-center rounded-[16px] border-2 border-dashed px-6 text-center transition-all focus:outline-none focus:ring-4 focus:ring-accent/20 disabled:cursor-wait lg:min-h-[420px] ${
                    dragOver
                      ? 'border-accent bg-accent-tint text-accent'
                      : 'border-hairline bg-surface text-ink-secondary hover:border-accent/45 hover:bg-surface-hover'
                  }`}
                >
                  <Icon name="folder" size={40} className="mb-5 text-ink-tertiary" />
                  <span className="text-lg font-medium text-ink">
                    {uploading
                      ? '正在上传图片…'
                      : dragOver
                        ? '松开鼠标，开始上传'
                        : '拖拽图片到此处，或点击选择'}
                  </span>
                  <span className="mt-2 max-w-xl text-sm leading-6 text-ink-tertiary">
                    支持 PNG / JPEG / WebP；长详情页会在本地分析时自动压缩和分条处理
                  </span>
                </button>
              ) : assets.length > 0 && !pendingDirectory ? (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                  {assets.map((asset) => (
                    <div key={asset.id} className="group relative rounded-[14px] border border-hairline bg-surface p-2">
                      <div className="aspect-[4/3] overflow-hidden rounded-[10px] bg-surface">
                        {asset.imageUrl ? <img src={toPreviewThumbnailUrl(asset.imageUrl, 480)} alt={asset.filename} className="h-full w-full object-cover" /> : <div className="h-full w-full" />}
                      </div>
                      <div className="mt-2 truncate text-xs text-ink-secondary">{asset.filename}</div>
                      <button
                        type="button"
                        onClick={() => void deleteAsset(asset.id)}
                        className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full bg-black/50 text-white opacity-60 transition hover:bg-fail group-hover:opacity-100"
                        title="删除此图片"
                        aria-label={`删除 ${asset.filename}`}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              {libraryReady && !pendingDirectory && (
                <p className="mt-3 text-xs text-ok">当前项目已有可复用卖点库，未上传新素材时也可直接生成。</p>
              )}
            </section>

            <section className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
              <div>
                <label className="label">脚本模型</label>
                <select
                  aria-label="脚本模型"
                  value={providerId}
                  onChange={(event) => changeProvider(event.target.value)}
                  className="input-field"
                  disabled={availableProviders.length === 0}
                >
                  {availableProviders.length === 0 && <option value="">暂无可用视觉模型</option>}
                  {availableProviders.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {providerOptionLabel(provider, hideTechnicalDetails)}
                    </option>
                  ))}
                </select>
                <p className="mt-1.5 break-words text-xs leading-5 text-ink-tertiary">
                  {selectedProvider
                    ? `本次识图、卖点整理和脚本生成统一使用 ${selectedProvider.model}${providerScopeHint}`
                    : noProviderHint}
                </p>
              </div>
              <div>
                <label className="label" htmlFor="script-production-mode">生产模式</label>
                <select id="script-production-mode" value={productionMode} onChange={(event) => {
                  const mode = event.target.value as ScriptProductionMode;
                  setProductionMode(mode);
                  if (mode === 'pain_solving_15s') setTargetDurationSec(15);
                }} className="input-field">
                  <option value="standard">多方向生成</option>
                  <option value="pain_solving_15s">痛点解决型 · 15秒</option>
                  <option value="template_rewrite">爆文模板改写</option>
                </select>
                {productionMode === 'pain_solving_15s' && <p className="mt-1.5 text-xs text-ink-tertiary">先筛选有依据的内容机会，再生成脚本；机会不足时少产，不凑数量。</p>}
                {productionMode === 'template_rewrite' && <p className="mt-1.5 text-xs text-ink-tertiary">先提取卖点建库，再在第 2 步挑选爆文模板，按参考文风改写成一条本家脚本。</p>}
              </div>
              <div>
                <label className="label">目标时长</label>
                <select disabled={productionMode === 'pain_solving_15s'} value={targetDurationSec} onChange={(event) => setTargetDurationSec(Number(event.target.value))} className="input-field">
                  {SCRIPT_TARGET_DURATION_OPTIONS.map((duration) => <option key={duration} value={duration}>{durationLabel(duration)}</option>)}
                </select>
                {productionMode === 'template_rewrite' && (
                  <p className="mt-1.5 text-xs text-ink-tertiary">写作估算 ≈ {targetDurationSec * 6} 中文字/条（±15%，不代表实际配音时长）</p>
                )}
              </div>
              {productionMode === 'template_rewrite' ? (
              <div>
                <label className="label">生成数量</label>
                <div className="flex h-9 items-center text-sm text-ink-secondary">第 2 步挑选爆文模板时决定</div>
              </div>
              ) : (
              <div>
                <label className="label">生成数量</label>
                <select value={requestedCount} onChange={(event) => setRequestedCount(Number(event.target.value))} className="input-field">
                  {SCRIPT_GENERATION_UI_OPTIONS.map((count) => <option key={count} value={count}>{count} 条并列方案</option>)}
                </select>
              </div>
              )}
            </section>

            {productionMode !== 'template_rewrite' && (
            <div>
              <label className="label">创作要求（可选）</label>
              <textarea
                value={creativeBrief}
                onChange={(event) => setCreativeBrief(event.target.value)}
                rows={4}
                placeholder="例如：面向 25-35 岁女性，风格自然可信，避免夸张功效，前三秒强调真实使用场景"
                className="input-field"
              />
            </div>
            )}

            <div className="flex items-center justify-between gap-4 border-t border-hairline pt-4">
              <p className="text-xs text-ink-tertiary">✓ 卖点首次提取后固定保存；以后再生成脚本直接复用，不重复识图。</p>
              <button
                type="button"
                onClick={() => {
                  if (productionMode === 'template_rewrite' && libraryReady && !pendingDirectory) {
                    chooseTemplates();
                    return;
                  }
                  void handleAnalyze();
                }}
                disabled={submitting || uploading || taskRunning || !providerId || (pendingDirectory ? !directoryPath.trim() : assets.length === 0 && !libraryReady)}
                className="btn-primary"
              >
                {uploading && sourceMode === 'directory' ? '正在导入图片…' : submitting
                  ? '正在创建任务…'
                  : productionMode === 'template_rewrite'
                    ? (libraryReady && !pendingDirectory ? '下一步：挑选爆文模板' : '分析图片，提取卖点')
                    : '分析并生成脚本'}
              </button>
            </div>
          </div>
        )}

        {step === 2 && canChooseTemplates && (
          <div className="space-y-5">
            {libraryPanel}
            <section className="rounded-[18px] border border-hairline p-4">
              <div className="mb-3">
                <h3 className="text-base font-semibold">挑选爆文模板</h3>
                <p className="mt-1 text-sm text-ink-secondary">卖点库已就绪。勾选 1-6 个模板，每个模板可选生成 1 条或多条变体，合计不超过 6 条。</p>
              </div>
              <TemplateRewritePicker
                active={active}
                projectId={projectId}
                libraryRevisionId={libraryRevisionId}
                selectedIds={templateEntryIds}
                onChange={setTemplateEntryIds}
                disabled={submitting}
              />
            </section>
            <div className="flex flex-wrap items-center justify-between gap-4 border-t border-hairline pt-4">
              <div className="min-w-0 text-xs text-ink-secondary">
                <p>✓ 复用已有卖点库，不重新识图；只有上传了新详情页才会重新识别。</p>
                <p className="mt-0.5 text-ink-tertiary" data-testid="template-next-summary">
                  按此选择将生成 {templateSelection.totalCount} 条脚本（单次上限 {templateSelection.maxCount} 条）
                  {templateSelection.atLimit ? '，已达上限' : ''}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button type="button" onClick={() => setStep(1)} className="btn-secondary">返回素材</button>
                <button
                  type="button"
                  onClick={() => void handleAnalyze()}
                  disabled={submitting || organizingLibrary || !providerId || (!regeneratePending && templateEntryIds.length === 0)}
                  className="btn-primary"
                >
                  {submitting ? '正在创建任务…' : regeneratePending ? '重试本次提交' : `按 ${templateSelection.templateCount} 个模板生成脚本（共 ${templateSelection.totalCount} 条）`}
                </button>
              </div>
            </div>
          </div>
        )}

        {step === 2 && !canChooseTemplates && task && (
          <div className="space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold">
                  {taskRunning
                    ? (task.status === 'queued' ? '任务排队中' : extractOnlyTask ? 'AI 正在提取详情页卖点' : task.mode === 'reuse' ? 'AI 正在生成新一组脚本' : 'AI 正在处理这组任务')
                    : task.status === 'failed'
                      ? '任务未通过'
                      : task.status === 'cancelled'
                        ? '任务已停止'
                        : extractOnlyTask
                          ? '卖点提取完成'
                          : '本组脚本已生成'}
                </h3>
                <p className="mt-1 text-sm text-ink-secondary">
                  {taskRunning
                    ? '你可以离开当前区域，生成过程会继续保留；长详情页首次提取通常需要几分钟。'
                    : task.status === 'cancelled'
                      ? '任务已手动停止；已保存的脚本仍可使用。'
                      : extractOnlyTask
                        ? extractionResultMessage(task.stages)
                        : '中间结果已保留；继续再生成时会复用产品卖点库。'}
                </p>
                {asText(task.inputSnapshot.providerModel) && (
                  <p className="mt-1 text-xs text-ink-tertiary">本次模型：{asText(task.inputSnapshot.providerModel)}</p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2.5">
                {taskRunning && <span className="h-2 w-2 animate-pulse rounded-full bg-accent" />}
                <span className="text-xs tabular-nums text-ink-tertiary">{formatClock(totalElapsed)}</span>
                {taskRunning && taskVerified && (
                  <button type="button" onClick={() => void cancelTask()} className="btn-secondary btn-sm text-fail">停止任务</button>
                )}
                {task.status === 'failed' && (
                  <button type="button" onClick={() => void retryTask()} className="btn-primary btn-sm">使用本次模型重试</button>
                )}
                <button type="button" onClick={() => setStep(1)} className="btn-secondary btn-sm">返回素材</button>
              </div>
            </div>

            <div className="h-1.5 overflow-hidden rounded-full bg-surface-subtle">
              <div
                className="h-full rounded-full bg-accent transition-all duration-500"
                style={{ width: `${Math.round((doneStageCount / stageTotal) * 100)}%` }}
              />
            </div>

            <div className="grid gap-5 lg:grid-cols-[minmax(260px,0.72fr)_minmax(0,1.28fr)]">
              <div className="rounded-[18px] border border-hairline bg-surface-subtle p-4">
                <div className="mb-3 text-[0.7rem] font-bold tracking-wide text-ink-tertiary">真实处理阶段</div>
                <div>
                  {task.stages.map((stage, index) => {
                    const message = stageMessage(stage, task);
                    const stageRunning = taskRunning && stage.status === 'running';
                    return (
                      <div key={`${stage.seq}-${stage.stage}`} className={`relative flex gap-3 pb-4 ${index === task.stages.length - 1 ? '' : 'before:absolute before:bottom-1 before:left-[9px] before:top-6 before:w-px before:bg-hairline before:content-[""]'}`}>
                        <span className={`z-[1] flex h-[19px] w-[19px] flex-none items-center justify-center rounded-full border text-[0.62rem] font-bold ${
                          stageRunning
                            ? 'border-accent bg-accent text-white'
                            : stage.status === 'succeeded'
                              ? 'border-ok bg-ok text-white'
                              : stage.status === 'failed'
                                ? 'border-fail bg-fail text-white'
                                : 'border-hairline bg-surface text-ink-tertiary'
                        }`}
                        >
                          {stage.status === 'succeeded' ? '✓' : stage.seq}
                        </span>
                        <div className="min-w-0 pt-px">
                          <div className={`text-xs font-semibold ${stageRunning ? 'text-accent' : stage.status === 'failed' ? 'text-fail' : 'text-ink-secondary'}`}>
                            {STAGE_LABELS[stage.stage] || stage.stage}
                          </div>
                          {message && <div className="mt-1 text-[0.68rem] leading-4 text-ink-tertiary">{message}</div>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {artifact && (
                <div className="flex min-w-0 flex-col rounded-[18px] border border-hairline p-4">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="text-[0.7rem] font-bold text-accent">{artifact.kicker}</div>
                      <div className="mt-1 text-base font-semibold">{artifact.title}</div>
                      {artifact.copy && <p className="mt-1.5 text-xs leading-5 text-ink-secondary">{artifact.copy}</p>}
                    </div>
                    <span className={`flex-none rounded-full px-2.5 py-1 text-[0.68rem] font-semibold ${
                      (artifact.status === '进行中' || artifact.status === '排队中') ? 'bg-accent-tint text-accent' : artifact.status === '未通过' ? 'bg-warn-tint text-warn' : artifact.status === '已停止' ? 'bg-surface-subtle text-ink-secondary' : 'bg-ok-tint text-ok'
                    }`}
                    >
                      {artifact.status}
                    </span>
                  </div>
                  {artifact.items.length > 0 && (
                    <div className="mt-4 grid gap-2.5 sm:grid-cols-2">
                      {artifact.items.map((item) => (
                        <div key={item.label} className="rounded-[14px] border border-hairline bg-surface-subtle p-3">
                          <div className="text-[0.65rem] text-ink-tertiary">{item.label}</div>
                          <div className="mt-1 truncate text-[0.8rem] font-semibold">{item.title}</div>
                          {item.copy && <div className="mt-1 text-[0.65rem] leading-4 text-ink-secondary">{item.copy}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="mt-auto pt-4">
                    {activityLines(task.stages).map((line, index) => (
                      <div key={`${line.time}-${index}`} className="flex items-start gap-2.5 border-t border-hairline py-2 text-[0.68rem] leading-4 text-ink-secondary">
                        <span className="w-12 flex-none tabular-nums text-ink-tertiary">{line.time}</span>
                        <span>{line.text}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {failureMessage && failureMessage !== artifact?.title && (
              <div className="rounded-[18px] border border-warn/30 bg-warn-tint p-4 text-sm">{failureMessage}</div>
            )}
            {task.status === 'cancelled' && (
              <div className="rounded-[18px] border border-hairline bg-surface-subtle p-4 text-sm text-ink-secondary">任务已手动停止；已保存的脚本仍可使用，未完成方案可稍后重新生成。</div>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="space-y-5" style={{ contain: 'layout inline-size' }}>
            {taskRunning && task && (
              <div className="flex items-center justify-between gap-3 rounded-[18px] border border-hairline bg-surface-subtle p-4" role="status">
                <div>
                  <p className="text-sm font-semibold">已保存 {task.succeededCount} / {task.requestedCount} 条，其他方案仍在生成</p>
                  <p className="mt-1 text-xs text-ink-secondary">可以先查看、复制已完成的脚本。已用时 {formatClock(totalElapsed)}</p>
                </div>
                <div className="flex shrink-0 gap-2">
                  <button type="button" onClick={() => setStep(2)} className="btn-secondary btn-sm">查看生成进度</button>
                  <button type="button" onClick={() => void cancelTask()} className="btn-secondary btn-sm text-fail">停止任务</button>
                </div>
              </div>
            )}
            {task?.inputSnapshot.productionMode === 'pain_solving_15s' && task.stages.some((stage) => stage.stage === 'plan' && stage.status === 'succeeded') && (
              <div className="rounded-[18px] border border-hairline bg-surface-subtle p-4 text-sm text-ink-secondary">
                {(() => {
                  const payload = task.stages.find((stage) => stage.stage === 'plan')!.payload;
                  const planning = payload.painPlanning as { shortageReason?: string } | undefined;
                  return <><p>目标 {task.requestedCount} 条，找到 {Number(payload.opportunityCount ?? 0)} 个内容机会，已保存 {task.succeededCount} 条。</p>
                    {Number(payload.shortageCount) > 0 && <p className="mt-1">{planning?.shortageReason || '有依据的内容机会不足，未凑数生成。'} 这部分不计为生成失败。</p>}</>;
                })()}
              </div>
            )}
            {task?.status === 'cancelled' && <p className="text-sm text-ink-secondary">任务已停止，已保存的脚本仍可使用。</p>}
            {task && ['partial', 'failed'].includes(task.status) && (
              <div className="rounded-[18px] border border-warn/30 bg-warn-tint p-4 text-sm">
                <p className="font-semibold">{task.failedCount > 0 ? `${task.failedCount} 条生成或校验失败，已保存方案可以使用` : "任务未完成，已保存方案可以使用"}</p>
                {(task.status === 'failed' || task.errorMessage) && <p className="mt-1 break-words text-xs">{task.status === 'failed' ? scriptTaskFailureMessage(task) : task.errorMessage}</p>}
                {(task.stages.find((stage) => stage.stage === 'generate')?.payload.errors as string[] | undefined)?.map((message, index) => (
                  <p key={index} className="mt-1 break-words text-xs">{message}</p>
                ))}
              </div>
            )}
            {libraryPanel}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold">脚本方案</h3>
                <p className="mt-1 text-sm text-ink-secondary">
                  每个方案当前显示的版本会自动供后续流程读取，无需再次确认。
                  {task?.status === 'partial' && ` 本次有 ${task.failedCount} 条未通过，可使用补跑。`}
                </p>
              </div>
              {showResultDetails && <div className="flex flex-wrap items-center justify-end gap-2">
                {libraryRevisionId && <span className="text-xs text-ok">✓ 再生成只复用卖点库，不重新识图</span>}
                <label className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-ink-secondary">
                  模式
                  <select aria-label="再生成模式" value={regenerateMode} onChange={(event) => {
                    const mode = event.target.value as ScriptProductionMode;
                    setRegenerateMode(mode);
                    if (mode === 'pain_solving_15s') setRegenerateDuration(15);
                  }} className="input-field h-8 w-[180px] px-1.5 py-0 text-xs">
                    <option value="standard">多方向生成</option>
                    <option value="pain_solving_15s">痛点解决型 · 15秒</option>
                    <option value="template_rewrite">爆文模板改写</option>
                  </select>
                </label>
                {/* F2：再生成一组可单独指定本次条数/秒数（不与第 1 页表单共享隐式状态）。 */}
                {regenerateMode !== 'template_rewrite' && <label className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-ink-secondary">
                  条数
                  <select value={regenerateCount} onChange={(event) => setRegenerateCount(Number(event.target.value))} className="input-field h-8 w-[68px] px-1.5 py-0 text-xs" aria-label="再生成条数">
                    {SCRIPT_GENERATION_UI_OPTIONS.map((count) => <option key={count} value={count}>{count}</option>)}
                  </select>
                </label>}
                <label className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-ink-secondary">
                  时长
                  <select disabled={regenerateMode === 'pain_solving_15s'} value={regenerateDuration} onChange={(event) => setRegenerateDuration(Number(event.target.value))} className="input-field h-8 w-[84px] px-1.5 py-0 text-xs" aria-label="再生成时长">
                    {SCRIPT_TARGET_DURATION_OPTIONS.map((duration) => <option key={duration} value={duration}>{durationLabel(duration)}</option>)}
                  </select>
                </label>
                <button type="button" onClick={regenerateGroup} disabled={submitting || taskRunning || organizingLibrary} className="btn-secondary btn-sm">{regeneratePending ? '重试本次提交' : regenerateMode === 'template_rewrite' ? '挑选模板再生成' : '再生成一组'}</button>
                {(task?.status === 'partial' || task?.status === 'failed') && (
                  <button type="button" onClick={() => void retryTask()} className="btn-secondary btn-sm">补跑缺失条目</button>
                )}
                <button type="button" onClick={() => setStep(1)} className="btn-secondary btn-sm">返回第 1 页</button>
                {scripts.length > 0 && onGoStep && (
                  <ToolbarButton variant="primary" onClick={() => onGoStep('video')}>下一步：去生成视频 →</ToolbarButton>
                )}
              </div>}
            </div>

            <div className="space-y-4">
              {currentScripts.map(({ script, content }, index) => {
                const revision = script.currentRevision;
                // 与原型一致：默认只展开第一个方案，其余收起，点击切换。
                const toggled = collapsedIds.includes(script.id);
                const collapsed = index === 0 ? toggled : !toggled;
                const usedPoints = showResultDetails && !collapsed
                  ? content?.sellingPointUsage?.filter((point) => point.status === 'used') || []
                  : [];
                return (
                  <article key={script.id} className="rounded-[18px] border border-hairline bg-surface">
                    <div className="flex items-start justify-between gap-4 p-4">
                      <div className="flex min-w-0 gap-3">
                        <div className="flex h-8 w-8 flex-none items-center justify-center rounded-[10px] bg-surface-subtle text-[0.7rem] font-bold text-ink-secondary">
                          {String(index + 1).padStart(2, '0')}
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h4 className="text-sm font-semibold">方案 {index + 1} · {script.scriptCode ? `${script.scriptCode.toLowerCase()} · ` : ''}{content?.title || '未命名方案'}</h4>
                            <span className="rounded-full bg-accent-tint px-2 py-0.5 text-[0.65rem] font-semibold text-accent">{content?.template || revision?.templateId || '模板'}</span>
                            <span className="rounded-full bg-surface-subtle px-2 py-0.5 text-[0.65rem] font-semibold text-ink-secondary">V{revision?.revisionNumber || 1}</span>
                            {task?.parentTaskId && script.generationTaskId === task.id && <span className="rounded-full bg-ok-tint px-2 py-0.5 text-[0.65rem] font-semibold text-ok">补跑</span>}
                          </div>
                          {showResultDetails && <div className="mt-1 text-xs leading-5 text-ink-secondary">
                            模板选择理由：{content?.templateRationale || revision?.templateRationale || '按切入点自动匹配'}
                          </div>}
                          {showResultDetails && content?.knowledgeContext && <KnowledgeBadge knowledgeContext={content.knowledgeContext} />}
                          {showResultDetails && content?.painSolving && <details className="mt-2 text-xs text-ink-secondary">
                            <summary className="cursor-pointer">查看内容策划依据 · {{ direct: '直接解决', diagnosis: '原因诊断', dilemma: '两难解决' }[content.painSolving.path]}</summary>
                            <div className="mt-2 space-y-1 rounded-lg bg-surface-subtle p-3">
                              <p>人群与场景：{content.painSolving.audience} · {content.painSolving.scenario}</p>
                              <p>核心问题：{content.painSolving.problem}</p>
                              <p>主卖点：{content.painSolving.main.label}{content.painSolving.support ? `；辅助卖点：${content.painSolving.support.label}` : ''}</p>
                              <p>内容命题：{content.painSolving.proposition}</p>
                              <p>匹配依据：{content.painSolving.matchReason}</p>
                              <p>时长为口播估算，成片以实际配音为准。</p>
                            </div>
                          </details>}
                          {showResultDetails && content?.recommendation && <RecommendationBlock recommendation={content.recommendation} />}
                          {showResultDetails && content?.templateRewrite && <TemplateRewriteBlock content={content} />}
                        </div>
                      </div>
                      <div className="flex flex-none flex-wrap justify-end gap-1.5">
                        <button type="button" onClick={() => toggleCollapsed(script.id)} className="btn-secondary btn-sm">{collapsed ? '完整脚本' : '收起脚本'}</button>
                        <button type="button" onClick={() => void copyScript(content?.fullScript || '')} className="btn-secondary btn-sm">复制</button>
                        {showResultDetails && <>
                          {!content?.painSolving && <button type="button" onClick={() => void switchRecommendation(script, content)} disabled={taskRunning || submitting} className="btn-secondary btn-sm" title={content?.templateRewrite ? '选择新的爆文模板，为这条脚本生成新版本' : '排除当前框架/钩子组合后重新推荐'}>{content?.productionMode === 'template_rewrite' || content?.templateRewrite ? '更换爆文模板' : '换一个框架/钩子'}</button>}
                          <button type="button" onClick={() => void regenerateOne(script.id)} disabled={taskRunning} className="btn-secondary btn-sm">再生成一版</button>
                          <button type="button" onClick={() => void loadHistory(script.id)} className="btn-secondary btn-sm">版本历史</button>
                        </>}
                      </div>
                    </div>
                    {!collapsed && content && (
                      <div className="border-t border-hairline p-4">
                        {showResultDetails && <>
                        <div className="grid gap-2.5 sm:grid-cols-2">
                          <div className="rounded-[14px] border border-hairline bg-surface-subtle p-3">
                            <div className="text-[0.65rem] font-semibold text-ink-tertiary">封面主标题</div>
                            <div className="mt-1 text-sm font-semibold">{content.coverTitleParts?.primary || '-'}</div>
                          </div>
                          <div className="rounded-[14px] border border-hairline bg-surface-subtle p-3">
                            <div className="text-[0.65rem] font-semibold text-ink-tertiary">封面副标题</div>
                            <div className="mt-1 text-sm font-semibold">{content.coverTitleParts?.secondary || '-'}</div>
                          </div>
                        </div>
                        <div className="mt-3 flex flex-wrap items-center gap-x-3.5 gap-y-1.5 rounded-[13px] border border-hairline px-3 py-2.5 text-[0.68rem] text-ink-secondary">
                          {/* 三类状态分开显示（方案 §4.1 / 审查 R2）：结尾检查、语义审核、时长互不代表；未审核不显示整体文案合格。 */}
                          {(() => {
                            const copyCheck = parseCopyCheck(revision?.validationJson);
                            return (
                              <>
                                {copyCheck.endingStatus === 'passed'
                                  ? <span className="font-semibold text-ok">✓ 结尾检查通过</span>
                                  : <span className="text-ink-tertiary">结尾检查未记录</span>}
                                {copyCheck.semanticReview === 'passed'
                                  ? <span className="font-semibold text-ok">✓ 语义审核通过</span>
                                  : copyCheck.semanticReview === 'failed'
                                    ? <span className="font-semibold text-warn">语义审核未通过</span>
                                    : <span className="text-ink-tertiary">语义审核未执行</span>}
                              </>
                            );
                          })()}
                          <span>目标 {content.targetDurationSec} 秒</span>
                          {typeof content.estimatedNarrationDurationSec === 'number' && (
                            <span>
                              预计口播 {content.estimatedNarrationDurationSec.toFixed(1)} 秒
                              {content.durationStatus === 'too_long' && <span className="ml-1 font-semibold text-warn">偏长</span>}
                              {content.durationStatus === 'too_short' && <span className="ml-1 font-semibold text-warn">偏短</span>}
                              {content.durationStatus === 'qualified' && <span className="ml-1 text-ok">在预算内</span>}
                            </span>
                          )}
                          <span>{content.contentCharacterCount} 字</span>
                          <span>版本 V{revision?.revisionNumber || 1} · {ORIGIN_LABELS[revision?.origin || ''] || revision?.origin || '-'}</span>
                          <span className="font-semibold text-ok">当前版本自动用于后续流程</span>
                        </div>
                        {usedPoints.length > 0 && (
                          <div className="mt-3 flex flex-wrap gap-1.5">
                            {usedPoints.map((point) => (
                              <span key={point.sellingPointId} className="rounded-full bg-ok-tint px-2 py-1 text-[0.65rem] font-semibold text-ok">✓ {point.title}</span>
                            ))}
                          </div>
                        )}
                        {content.direction && <p className="mt-3 text-xs leading-5 text-ink-secondary">{content.direction}</p>}
                        </>}
                        <div className="mt-3 rounded-[14px] bg-surface-subtle">
                          {showResultDetails && <div className="flex items-center justify-between border-b border-hairline px-3.5 py-2.5">
                            <span className="text-[0.7rem] font-semibold">完整配音稿</span>
                            <button type="button" onClick={() => toggleCollapsed(script.id)} className="text-[0.65rem] text-ink-tertiary hover:text-ink">收起</button>
                          </div>}
                          <ScriptNarration text={content.fullScript || '（无脚本内容）'} />
                        </div>
                        <EditBox
                          script={script}
                          content={content}
                          showMetrics={showResultDetails}
                          projectId={projectId}
                          onSaved={() => { void loadScripts(); }}
                        />
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {templateSwitchScript && (
        <ScriptTemplateSwitchDialog
          active={active}
          projectId={projectId}
          scriptId={templateSwitchScript.scriptId}
          targetDurationSec={templateSwitchScript.targetDurationSec}
          libraryRevisionId={libraryRevisionId}
          providerId={providerId}
          onClose={() => setTemplateSwitchScript(null)}
          onCreated={(nextTask) => {
            setTemplateSwitchScript(null);
            setProductionMode('template_rewrite');
            updateTask(nextTask);
            setStep(2);
          }}
        />
      )}

      {historyScript && (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/20" onClick={() => { setHistoryFor(''); setHistoryRevisions([]); }} />
          <aside className="absolute bottom-0 right-0 top-0 flex w-[min(460px,94vw)] flex-col bg-surface shadow-2xl">
            <div className="flex items-start justify-between gap-4 border-b border-hairline p-5">
              <div>
                <div className="text-base font-semibold">版本历史</div>
                <div className="mt-1 text-xs leading-5 text-ink-secondary">
                  {historyScript.content?.title || '未命名方案'} · 当前版本 V{historyScript.script.currentRevision?.revisionNumber || 1}；切换后自动供后续流程读取
                </div>
              </div>
              <button type="button" onClick={() => { setHistoryFor(''); setHistoryRevisions([]); }} className="flex h-7 w-7 flex-none items-center justify-center rounded-full bg-surface-subtle text-ink-secondary" aria-label="关闭">
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-5">
              <div className="space-y-2.5">
                {[...historyRevisions].reverse().map((revision) => {
                  const isCurrent = revision.id === historyScript.script.currentRevisionId;
                  const preview = parseContent(revision.contentJson)?.fullScript || '';
                  return (
                    <div key={revision.id} className="rounded-[15px] border border-hairline p-3.5">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2 text-xs font-semibold">
                          <span className="rounded-full bg-accent-tint px-2 py-0.5 text-[0.65rem] font-semibold text-accent">V{revision.revisionNumber}</span>
                          <span>{ORIGIN_LABELS[revision.origin] || revision.origin}</span>
                          {isCurrent && <span className="rounded-full bg-ok-tint px-2 py-0.5 text-[0.65rem] font-semibold text-ok">当前版本</span>}
                        </div>
                        <span className="text-[0.65rem] text-ink-tertiary">{timeLabel(revision.createdAt)}</span>
                      </div>
                      {preview && <p className="mt-2 line-clamp-3 text-xs leading-5 text-ink-secondary">{preview}</p>}
                      <div className="mt-2.5">
                        <button
                          type="button"
                          disabled={isCurrent}
                          onClick={() => void switchRevision(historyScript.script.id, revision.id)}
                          className={isCurrent ? 'btn-secondary btn-sm' : 'btn-primary btn-sm'}
                        >
                          {isCurrent ? '当前版本' : '切换到此版'}
                        </button>
                      </div>
                    </div>
                  );
                })}
                {historyRevisions.length === 0 && <div className="py-8 text-center text-xs text-ink-tertiary">正在读取版本历史…</div>}
              </div>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}

/** 解析保存版本上的文案检查快照（方案 §4.1 / 审查 R2）：历史版本缺字段按未记录处理，不补成合格。 */
function parseCopyCheck(validationJson?: string): { endingStatus?: string; semanticReview?: string; reviewFingerprint?: string } {
  if (!validationJson) return {};
  try {
    const parsed = JSON.parse(validationJson) as { copyCheck?: { endingStatus?: string; semanticReview?: string; reviewFingerprint?: string } };
    return parsed.copyCheck || {};
  } catch {
    return {};
  }
}

/**
 * 爆文模板改写结果块（迁移方案 §3.1.6 / §4.4）：
 * 来源模板、文风、结构来源、写作字数估算、降级标记、修改说明与原文对照（文字差异）。
 * 字数是写作估算（秒×6），不代表实际配音时长；文字差异不宣称原创率。
 */
function TemplateRewriteBlock({ content }: { content: ScriptStudioScriptContent }) {
  const meta = content.templateRewrite!;
  const [showCompare, setShowCompare] = useState(false);
  const degraded = [
    meta.filterDegraded,
    meta.styleDegraded,
    meta.humanizeDegraded,
    meta.smoothDegraded,
  ].filter((item) => item && item.trim());
  return (
    <div className="mt-2 space-y-2 rounded-[14px] bg-surface-subtle p-3 text-xs text-ink-secondary">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-semibold text-ink">爆文模板：{meta.scriptCode ? `${meta.scriptCode.toLowerCase()} · ` : ''}{meta.templateName || meta.templateTitle}</span>
        {meta.category && <span>{meta.category}{meta.subCategory ? ` · ${meta.subCategory}` : ''}</span>}
        {meta.stylePresetName && <span>文风：{meta.stylePresetName}</span>}
        <span title={meta.structureOrigin === 'fallback' ? '表格未提供结构，使用默认结构' : '结构来自模板表格'}>
          结构：{meta.structureOrigin === 'fallback' ? '默认（表格未提供）' : '模板表格'}
        </span>
        <span title="写作字数估算（秒×6，±15%），不代表实际配音时长">写作目标 ≈{meta.targetChars} 中文字</span>
      </div>
      {degraded.length > 0 && (
        <div className="space-y-0.5">
          {degraded.map((item, index) => (
            <p key={index} className="text-warn">降级：{item}</p>
          ))}
        </div>
      )}
      <div>
        <p className="font-semibold text-ink-tertiary">修改说明（模型自述，非证据审核）</p>
        {meta.noteMissing || !meta.note ? (
          <p className="mt-0.5 text-ink-tertiary">未生成修改说明。</p>
        ) : (
          <p className="mt-0.5 whitespace-pre-wrap leading-5">{meta.note}</p>
        )}
      </div>
      <div>
        <button type="button" className="text-accent" onClick={() => setShowCompare((current) => !current)}>
          {showCompare ? '收起原文对照' : '对比参考文案（文字差异）'}
        </button>
        {showCompare && <TemplateDiffView refText={meta.refText} generated={content.fullScript} />}
      </div>
    </div>
  );
}

/** 原文对照：橙色=参考文案被替换的词，红色=生成的新词；仅为文字差异，不代表原创率。 */
function TemplateDiffView({ refText, generated }: { refText: string; generated: string }) {
  const marks = diffMarkWords(refText, generated);
  const refWords = marks.filter((mark) => mark.del || !mark.diff);
  const genWords = marks.filter((mark) => !mark.del);
  return (
    <div className="mt-2">
      <p className="text-[0.65rem] leading-4 text-ink-tertiary">
        橙色 = 参考文案中被替换掉的词 ｜ 红色 = 生成文案的新词（未标色 = 两边相同）。这只是文字差异对照，不是原创率或合规证明。
      </p>
      <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
        <div className="max-h-36 overflow-y-auto rounded-[10px] border border-hairline bg-surface p-2.5 leading-6">
          <p className="mb-1 text-[0.65rem] font-semibold text-ink-tertiary">参考文案</p>
          {refWords.map((mark, index) => (
            <span key={index} className={mark.diff ? 'rounded bg-warn-tint px-0.5' : undefined}>{mark.w}</span>
          ))}
        </div>
        <div className="max-h-36 overflow-y-auto rounded-[10px] border border-hairline bg-surface p-2.5 leading-6">
          <p className="mb-1 text-[0.65rem] font-semibold text-ink-tertiary">生成文案</p>
          {genWords.map((mark, index) => (
            <span key={index} className={mark.diff ? 'rounded bg-fail/10 px-0.5' : undefined}>{mark.w}</span>
          ))}
        </div>
      </div>
    </div>
  );
}

function LibraryEditor({
  projectId,
  revision,
  onSaved,
}: {
  projectId: string;
  revision: LibraryRevisionViewLite;
  onSaved: () => void;
}) {
  const [edits, setEdits] = useState<Array<{ sellingPointId: string; usable?: boolean; disabledByUser?: boolean; detailText?: string }>>(
    revision.sellingPoints.map((point) => ({ sellingPointId: point.id, usable: point.evidenceGate !== 'failed' && point.usable === 1 && point.disabledByUser !== 1, disabledByUser: point.disabledByUser === 1 })),
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [detailEditingFor, setDetailEditingFor] = useState('');
  const [detailDraft, setDetailDraft] = useState('');
  const save = async () => {
    setSaving(true);
    setSaveError('');
    try {
      const response = await fetch(`/api/projects/${projectId}/script-studio/library`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ edits, baseRevisionId: revision.id }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || data.error || '保存选择失败');
      onSaved();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : '保存选择失败，请重试');
    } finally {
      setSaving(false);
    }
  };
  const detailStatusLabel = (point: (typeof revision.sellingPoints)[number]): { text: string; className: string } => {
    const edited = edits.find((edit) => edit.sellingPointId === point.id);
    const detailText = edited?.detailText ?? point.detailText ?? '';
    if (!detailText.trim()) return { text: '无详解（爆文模板改写模式不可用，可编辑补充）', className: 'text-warn' };
    const status = point.detailStatus ?? 'missing';
    if (edited?.detailText !== undefined && edited.detailText !== (point.detailText ?? '')) {
      return { text: '详解已修改，保存后重新校验', className: 'text-accent' };
    }
    if (status === 'verified') return { text: '详解可用', className: 'text-ok' };
    if (status === 'unverified') return { text: '详解含未获支持的数值/材质/功效，爆文模板改写暂不可用', className: 'text-warn' };
    return { text: '无详解（爆文模板改写模式不可用，可编辑补充）', className: 'text-warn' };
  };
  return (
    <div className="rounded-[18px] border border-hairline bg-surface-subtle p-4">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h4 className="text-base font-semibold">选择保留的卖点</h4>
          <p className="mt-1 text-xs text-ink-secondary">V{revision.revisionNumber} · {revision.productName || '未识别商品'} · {revision.category || ''}</p>
        </div>
        <button type="button" onClick={() => void save()} disabled={saving} className="btn-primary btn-sm">{saving ? '保存中…' : '保存选择'}</button>
      </div>
      <p className="mb-3 text-xs text-ink-secondary">默认勾选可用卖点；取消勾选即可排除，之后也能重新保留。「详解」供爆文模板改写模式使用，编辑后与选择一起保存为新修订，不会修改已生成的脚本或正在运行的任务。</p>
      {saveError && <p className="mb-3 text-sm text-fail" role="alert">{saveError}</p>}
      <div className="space-y-2">
        {revision.sellingPoints.map((point) => {
          const detailStatus = detailStatusLabel(point);
          const editedDetail = edits.find((edit) => edit.sellingPointId === point.id)?.detailText;
          const currentDetail = editedDetail ?? point.detailText ?? '';
          return (
          <div key={point.id} className="rounded-[14px] border border-hairline bg-surface p-3 text-sm">
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={point.evidenceGate !== 'failed' && (edits.find((edit) => edit.sellingPointId === point.id)?.usable ?? point.usable === 1)}
              aria-label={`保留卖点：${point.title}`}
              disabled={saving || point.evidenceGate === 'failed'}
              onChange={(event) => {
                setEdits((current) => current.map((edit) => (
                  edit.sellingPointId === point.id ? { ...edit, usable: event.target.checked, disabledByUser: !event.target.checked } : edit
                )));
              }}
            />
            <span className="min-w-0 flex-1">
              <span className="font-medium">{point.title}</span>
              <span className="ml-2 text-xs text-ink-tertiary">{point.evidenceGate === 'passed' ? '已通过二次证据检查' : point.evidenceGate === 'skipped' ? 'AI 识图 · 未复核' : '未通过检查，不可用'}</span>
              <span className="mt-1 block text-xs text-ink-secondary">{point.factText}</span>
              {parseEvidenceRefsDisplay(point.evidenceRefsJson) && (
                <span className="mt-0.5 block text-[0.65rem] text-ink-tertiary">证据定位：{parseEvidenceRefsDisplay(point.evidenceRefsJson)}</span>
              )}
            </span>
          </label>
          <div className="mt-2 rounded-[10px] bg-surface-subtle p-2.5 pl-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <span className="text-[0.65rem] font-semibold text-ink-tertiary">详解（爆文模板改写用）</span>
                <span className={`ml-2 text-[0.65rem] ${detailStatus.className}`}>{detailStatus.text}</span>
                {currentDetail.trim() ? (
                  <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-ink-secondary">{currentDetail}</p>
                ) : (
                  <p className="mt-1 text-xs text-ink-tertiary">本次提取未输出详解。</p>
                )}
              </div>
              <button
                type="button"
                className="btn-secondary btn-sm shrink-0"
                disabled={saving || point.evidenceGate === 'failed'}
                onClick={() => { setDetailEditingFor(point.id); setDetailDraft(currentDetail); }}
              >
                编辑详解
              </button>
            </div>
            {detailEditingFor === point.id && (
              <div className="mt-2 space-y-2">
                <textarea
                  value={detailDraft}
                  onChange={(event) => setDetailDraft(event.target.value)}
                  rows={3}
                  className="input-field text-xs"
                  placeholder="例如：层板可调 → 可根据物品高度调整收纳。详解中的数字、材质、功效必须在事实或证据中有依据，否则保存后仍不可用。"
                />
                <div className="flex justify-end gap-2">
                  <button type="button" className="btn-secondary btn-sm" onClick={() => setDetailEditingFor('')}>取消</button>
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    onClick={() => {
                      setEdits((current) => current.map((edit) => (
                        edit.sellingPointId === point.id ? { ...edit, detailText: detailDraft } : edit
                      )));
                      setDetailEditingFor('');
                    }}
                  >
                    应用（待保存）
                  </button>
                </div>
              </div>
            )}
          </div>
          </div>
          );
        })}
      </div>
    </div>
  );
}

function EditBox({
  script,
  content,
  showMetrics,
  projectId,
  onSaved,
}: {
  script: ScriptView;
  content: ScriptStudioScriptContent;
  showMetrics: boolean;
  projectId: string;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(content.fullScript);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  // 08 号票（V11）：边打字边按现有每秒字数与片头时长算字数/预计时长，并提示偏长或在预算内。
  // 规则来自 `lib/script-studio/panel-rules.ts`（与生成侧 `durationStatus` 同一口径）。
  const targetDurationSec = content.targetDurationSec || 15;
  const save = async () => {
    setSaving(true);
    setSaveError('');
    try {
      // 手改一律形成新的项目脚本版本（origin=manual_edit），旧版本留在版本历史里可切回。
      const metrics = scriptLiveMetrics(text, targetDurationSec);
      const nextContent: ScriptStudioScriptContent = {
        ...content,
        fullScript: text,
        segments: content.segments.map((segment, index) => ({
          ...segment,
          narration: text.split('\n')[index] || segment.narration,
          subtitle: segment.subtitle,
        })),
        contentCharacterCount: metrics.characterCount,
        estimatedNarrationDurationSec: metrics.estimatedNarrationSec,
        durationStatus: metrics.status,
      };
      const response = await fetch(`/api/projects/${projectId}/script-studio/scripts/${script.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contentJson: nextContent,
          targetDurationSec,
          estimatedDurationSec: metrics.estimatedNarrationSec,
          origin: 'manual_edit',
        }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { message?: string; error?: string };
        setSaveError(data.message || data.error || `保存失败（HTTP ${response.status}）`);
        return;
      }
      onSaved();
      setEditing(false);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  };
  const metricsBar = (editing || showMetrics) && <ScriptLiveMetrics text={text} targetDurationSec={targetDurationSec} />;
  if (!editing) {
    return (
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        {metricsBar}
        <button type="button" onClick={() => { setText(content.fullScript); setSaveError(''); setEditing(true); }} className="btn-secondary btn-sm">编辑</button>
      </div>
    );
  }
  return (
    <div className="mt-3 space-y-2">
      <textarea
        value={text}
        onChange={(event) => setText(event.target.value)}
        rows={8}
        className="input-field"
        aria-label="完整配音稿（可手改）"
      />
      {metricsBar}
      {saveError && <p className="text-xs text-fail" role="alert">{saveError}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => setEditing(false)} className="btn-secondary btn-sm">取消</button>
        <button type="button" onClick={() => void save()} disabled={saving} className="btn-primary btn-sm">{saving ? '保存中…' : '保存为新版本'}</button>
      </div>
    </div>
  );
}

function ScriptLiveMetrics({ text, targetDurationSec }: { text: string; targetDurationSec: number }) {
  const metrics = scriptLiveMetrics(text, targetDurationSec);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.68rem] text-ink-secondary" data-testid="script-live-metrics">
      <span>目标 {targetDurationSec} 秒</span>
      <span>
        预计口播 <span className="tabular-nums">{metrics.estimatedNarrationSec.toFixed(1)}</span> 秒
        <span
          className={`ml-1 font-semibold ${metrics.status === 'qualified' ? 'text-ok' : 'text-warn'}`}
          data-testid="script-budget-status"
        >
          {metrics.label}
        </span>
      </span>
      <span><span className="tabular-nums" data-testid="script-character-count">{metrics.characterCount}</span> 字</span>
      <span className="text-ink-tertiary">预算 {metrics.minContentCharacters}–{metrics.maxContentCharacters} 字（每秒 4.2 字，片头 {metrics.introDurationSec} 秒不算口播）</span>
    </div>
  );
}

interface KnowledgeContextView {
  matchStatus: 'matched' | 'unmatched';
  canonicalName?: string | null;
  searchTermsUsed?: string[];
  sourceRows?: Array<number | string>;
}

/** 知识库匹配状态徽标：未匹配用中性提示，不使用失败色或阻断按钮（方案 §6.6）。 */
function KnowledgeBadge({ knowledgeContext }: { knowledgeContext: KnowledgeContextView }) {
  if (knowledgeContext.matchStatus === 'unmatched') {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="rounded-full bg-surface-subtle px-2 py-0.5 text-[0.65rem] font-semibold text-ink-tertiary">未匹配策略</span>
        <span className="text-[0.68rem] text-ink-tertiary">未匹配产品策略，已按详情页卖点正常生成</span>
      </div>
    );
  }
  const terms = (knowledgeContext.searchTermsUsed || []).filter(Boolean);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      <span className="rounded-full bg-ok-tint px-2 py-0.5 text-[0.65rem] font-semibold text-ok">已匹配策略</span>
      <span className="text-[0.68rem] text-ink-secondary">
        统一名称「{knowledgeContext.canonicalName || '-'}」{terms.length > 0 ? ` · 埋词：${terms.join('、')}` : ''}
      </span>
    </div>
  );
}

interface RecommendationView {
  framework?: {
    name?: string;
    structure?: string[];
    rationale?: string;
  } | null;
  copyHook?: {
    type?: string;
    subtype?: string;
    formula?: string;
    example?: string;
    rationale?: string;
  } | null;
  visualHook?: {
    group?: string;
    name?: string;
    formula?: string;
    guidance?: string;
    referenceAssetIds?: string[];
    rationale?: string;
  } | null;
}

/** 推荐说明（框架/文案钩子/画面钩子）；参考图按需展开，不嵌入正文（方案 §2.7/§6.5）。 */
function RecommendationBlock({ recommendation }: { recommendation: RecommendationView }) {
  const [showRefs, setShowRefs] = useState(false);
  const assetIds = recommendation.visualHook?.referenceAssetIds || [];
  return (
    <div className="mt-2 space-y-1.5 rounded-[12px] border border-hairline bg-surface-subtle p-3">
      {recommendation.framework && (
        <div className="text-[0.68rem] text-ink-secondary">
          <span className="font-semibold text-ink">核心框架</span>：{recommendation.framework.name}
          {recommendation.framework.rationale ? <span className="text-ink-tertiary">（{recommendation.framework.rationale}）</span> : null}
          {(recommendation.framework.structure || []).length > 0 && (
            <span className="ml-1.5 text-ink-tertiary">节奏：{(recommendation.framework.structure || []).join(' → ')}</span>
          )}
        </div>
      )}
      {recommendation.copyHook && (
        <div className="text-[0.68rem] text-ink-secondary">
          <span className="font-semibold text-ink">文案钩子</span>：{recommendation.copyHook.type || ''} / {recommendation.copyHook.subtype || ''}
          {recommendation.copyHook.formula ? <span className="text-ink-tertiary"> · 公式：{recommendation.copyHook.formula}</span> : null}
        </div>
      )}
      {recommendation.visualHook && (
        <div className="text-[0.68rem] text-ink-secondary">
          <span className="font-semibold text-ink">画面钩子</span>：{recommendation.visualHook.name || '-'}
          {recommendation.visualHook.formula ? <span className="text-ink-tertiary"> · 画面公式：{recommendation.visualHook.formula}</span> : null}
          {recommendation.visualHook.guidance ? <span className="text-ink-tertiary"> · {recommendation.visualHook.guidance}</span> : null}
          {assetIds.length > 0 && (
            <button type="button" onClick={() => setShowRefs((value) => !value)} className="ml-1.5 text-accent hover:underline">
              {showRefs ? '收起参考图' : '查看参考图'}
            </button>
          )}
        </div>
      )}
      {showRefs && assetIds.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-2">
          {assetIds.map((assetId) => (
            <img
              key={assetId}
              src={toPreviewThumbnailUrl(`/api/script-studio/template-assets/${assetId}`, 480)}
              alt="画面钩子参考图"
              className="h-16 w-16 rounded-lg border border-hairline object-cover"
              loading="lazy"
            />
          ))}
        </div>
      )}
    </div>
  );
}
