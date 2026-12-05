import type { ModelPreset, ModelSource, SoundMode, StoryStructure } from '@/lib/one-click-film/contract';
import { PROVIDER_CONTENT_FILTER_HINT } from '@/lib/script-providers/error-diagnostics';

/** 一键成片工作台的客户端数据形状：只描述界面真正读到的字段。 */

export interface FilmImage {
  id: string;
  filename: string;
  usage: string;
  url: string;
}

export interface FilmPoint {
  text: string;
  originalText?: string;
  sourceImageId: string | null;
  sourceLabel: string;
  evidenceRefs: Array<{ imageId: string; label: string; locator?: string }>;
  kind: 'appearance' | 'usage' | 'claim';
  selected: boolean;
  edited?: boolean;
}

export interface FilmAnalysis {
  id: string;
  versionNumber: number;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  sourceImageIds: string[];
  providerId?: string;
  productName: string;
  appearance: string;
  sceneClues: string;
  suggestedModel?: string;
  confirmedAt: string | null;
  confirmedProductName: string;
  errorMessage: string | null;
  createdAt: string;
  points: FilmPoint[];
}

export interface FilmEntry {
  id: string;
  code: string;
  ordinal: number;
  structure: StoryStructure;
  structureSource: 'auto' | 'batch' | 'individual';
  soundMode: SoundMode;
  modelPreset: ModelPreset;
  modelCustom: string;
  modelSource: ModelSource;
  status: 'pending' | 'draft' | 'confirmed';
  title: string;
  subtitle: string;
  subtitleExplicit?: boolean;
  outline: string;
  narration: string;
  promptText: string;
  promptDurationSec: number;
  promptAspectRatio: string;
  scriptRevision: number;
  scriptConfirmedAt: string | null;
  productNameSnapshot: string;
  sellingPointsSnapshot: string[];
  ttsProviderId: string;
  ttsVoice: string;
  ttsSpeed: number;
}

export interface FilmProject {
  id: string;
  name: string;
  storeCode: string;
  productCode: string;
  productSubmodel: string;
  productionType: string;
  editorName: string;
  createdAt: string;
}

export interface FilmAnalysisProvider {
  id: string;
  name: string;
  model?: string;
}

export interface FilmState {
  project: FilmProject;
  /** 首次进入时还没有任何分析/脚本记录，后端返回 null。 */
  run: { id: string; currentAnalysisId: string | null } | null;
  images: FilmImage[];
  analysisProviders?: FilmAnalysisProvider[];
  analyses: Array<{
    id: string;
    versionNumber: number;
    status: string;
    productName: string;
    confirmedAt: string | null;
    errorMessage: string | null;
    createdAt: string;
  }>;
  analysis: FilmAnalysis | null;
  latestFailedAnalysis?: FilmAnalysis | null;
  entries: FilmEntry[];
  retiredEntries?: FilmEntry[];
}

export const STAGE_TABS = [
  { id: 'upload', label: '上传素材' },
  { id: 'analysis', label: '分析内容' },
  { id: 'scripts', label: '生成脚本' },
  { id: 'generation', label: '生成视频' },
  { id: 'review', label: '审片与导出' },
] as const;

export type StageTabId = (typeof STAGE_TABS)[number]['id'];

export function parseStageTab(value: string | null | undefined): StageTabId {
  if (value === 'packaging') return 'review';
  return STAGE_TABS.some((tab) => tab.id === value) ? value as StageTabId : 'upload';
}

export const SCENE_USAGE = 'scene_seed';
export const DETAIL_USAGE = 'detail_page';

export function imagesOf(state: Pick<FilmState, 'images'>, usage: string): FilmImage[] {
  return state.images.filter((image) => image.usage === usage);
}

/** 场景图与详情页都可以被选为分析来源。 */
export function analysisSourceIds(state: Pick<FilmState, 'images'>): string[] {
  return state.images.filter((image) => image.usage === SCENE_USAGE || image.usage === DETAIL_USAGE).map((image) => image.id);
}

export function analysisRejectionTitle(analysis: FilmAnalysis | null): string | null {
  if (analysis?.status !== 'failed' || !analysis.errorMessage) return null;
  if (analysis.errorMessage.includes(PROVIDER_CONTENT_FILTER_HINT)) return '上游内容审核拒绝了本次分析';
  if (analysis.errorMessage.includes('（HTTP 451）')) return '模型服务拒绝了本次分析（HTTP 451）';
  return null;
}
