import type Database from 'better-sqlite3';
import { getDb } from '../db.ts';
import { completeJson, getAvailableProviders } from '../script-providers/index.ts';
import { providerErrorDiagnostic } from '../script-providers/error-diagnostics.ts';
import { tileSourceImages } from '../script-studio/tiling.ts';
import { writeLog } from '../logger.ts';
import { parseSuggestedModel } from './contract.ts';
import { normalizeSellingPointDraft, type SellingPointDraft } from './selling-points.ts';
import {
  getAnalysis,
  markAnalysisFailed,
  markAnalysisSucceeded,
  type OneClickFilmAnalysis,
} from './store.ts';

/**
 * 素材分析：把本项目选中的场景图/详情页切成视觉模型可读的切片，
 * 解析成「带来源的卖点」并落库。
 *
 * 只选场景图也能分析外观与可观察的使用动作。具体功能主张需要详情页证据。
 */

interface VisionPoint {
  text: string;
  kind: 'appearance' | 'usage' | 'claim';
  sourcePageIndex: number | null;
  tileRefs: string[];
}

interface VisionResult {
  productName: string;
  appearance: string;
  sceneClues: string;
  suggestedModel: string;
  points: VisionPoint[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseVisionResult(value: unknown): VisionResult {
  const record = asRecord(value);
  const points: VisionPoint[] = [];
  const rawPoints = Array.isArray(record.points) ? record.points : Array.isArray(record.sellingPoints) ? record.sellingPoints : [];
  for (const raw of rawPoints) {
    const item = asRecord(raw);
    const text = asString(item.text) || asString(item.factText) || asString(item.title);
    if (!text) continue;
    const kindRaw = asString(item.kind).toLowerCase();
    const kind = kindRaw === 'appearance' || kindRaw === 'usage' ? kindRaw : 'claim';
    const tileRefs = Array.isArray(item.tileRefs)
      ? item.tileRefs.map((ref) => asString(ref)).filter(Boolean)
      : [];
    points.push({
      text,
      kind,
      sourcePageIndex: typeof item.sourcePageIndex === 'number' && Number.isInteger(item.sourcePageIndex)
        ? item.sourcePageIndex : null,
      tileRefs,
    });
  }
  return {
    productName: asString(record.productName),
    appearance: asString(record.appearance),
    sceneClues: asString(record.sceneClues),
    suggestedModel: parseSuggestedModel(record.suggestedModel),
    points,
  };
}

export function listOneClickFilmVisionProviders() {
  return getAvailableProviders().filter((provider) => provider.configured && provider.supportsVision);
}

export function pickVisionProvider(requestedProviderId?: string) {
  if (requestedProviderId) {
    const requested = getAvailableProviders().find((provider) => provider.id === requestedProviderId);
    if (!requested) throw new Error(`未知的脚本模型 ${requestedProviderId}`);
    if (!requested.configured) throw new Error(`${requested.name} 未配置完整：${(requested.missing ?? []).join(', ')}`);
    if (!requested.supportsVision) throw new Error(`${requested.name} 不支持图片识别`);
    return requested;
  }
  const first = listOneClickFilmVisionProviders()[0];
  if (!first) throw new Error('没有已配置且支持图片识别的脚本模型，请先在设置里配置');
  return first;
}

export async function runOneClickFilmAnalysis(input: {
  analysisId: string;
  providerId?: string;
  signal?: AbortSignal;
  db?: Database.Database;
  activate?: boolean;
}): Promise<OneClickFilmAnalysis> {
  const db = input.db ?? getDb();
  const analysis = getAnalysis(db, input.analysisId);
  if (!analysis) throw new Error('分析任务不存在');

  try {
    const provider = pickVisionProvider(input.providerId);
    const tileSet = await tileSourceImages(db, analysis.projectId, analysis.sourceImageIds, {
      signal: input.signal,
      directVision: true,
    });
    const tiles = tileSet.pages.flatMap((page) => page.tiles.map((tile) => ({
      mimeType: tile.mimeType,
      imageBase64: tile.imageBase64,
    })));
    if (tiles.length === 0) throw new Error('没有可读取的素材图片');

    const sourceUsage = db.prepare('SELECT usage FROM image_assets WHERE projectId = ? AND id = ?').pluck();
    const hasDetailPage = tileSet.pages.some((page) => sourceUsage.get(analysis.projectId, page.imageAssetId) === 'detail_page');
    const raw = await completeJson<unknown>({
      providerId: provider.id,
      model: analysis.model || provider.model,
      systemPrompt: '你是电商种草素材分析器。只返回一个 JSON 对象，不输出解释。只写图片中能直接看到或可合理观察到的内容，不得编造参数、材质、认证或功效。',
      userPrompt: JSON.stringify({
        task: 'analyze_product_material_for_short_video',
        imageCount: tileSet.pages.length,
        tileCount: tiles.length,
        requirements: [
          '识别产品名称、外观特征（颜色、结构、场景线索）与可用于短视频的卖点',
          '判断产品最适合的出镜人物 suggestedModel：儿童用品（如儿童沙发、童床、学习桌、玩具等）填 child，需要家长陪伴/亲子共用的填 parent_child，明确面向成年女性/男性填 adult_female/adult_male，更适合纯产品展示无人物填 none，不确定或通用填 auto',
          '每条卖点给出 text、kind、sourcePageIndex、tileRefs',
          'kind=appearance 表示外观特征；kind=usage 表示可从画面推断的使用动作或体验；kind=claim 表示具体功能主张',
          'kind=claim 必须能在图片中找到明确证据（文字或可辨认结构）；找不到证据时不要输出该条',
          hasDetailPage
            ? '详情页可用于支撑具体功能主张；tileRefs 使用 1 起的整页切片编号'
            : '本次没有详情页：只输出外观与可观察的使用动作，不要输出具体功能主张',
          '不要输出价格、促销、限时活动、赠品、销量排名等时效信息',
          'sourcePageIndex 是图片在本次素材列表中的 0 起序号',
        ],
        output: {
          productName: 'string',
          appearance: 'string',
          sceneClues: 'string',
          suggestedModel: 'auto|none|adult_female|adult_male|child|parent_child',
          points: [{ text: 'string', kind: 'appearance|usage|claim', sourcePageIndex: 'number', tileRefs: ['string'] }],
        },
      }),
      temperature: 0.4,
      images: tiles,
      signal: input.signal,
      usageContext: {
        enabled: true, projectId: analysis.projectId, refType: 'one-click-film-analysis', refId: analysis.id,
      },
      executionContext: {
        taskId: analysis.id, step: 'analyze',
        scope: { resourceType: 'project', resourceId: analysis.projectId },
        inputRevision: analysis.sourceFingerprint,
      },
    });

    const parsed = parseVisionResult(raw);
    const pageByIndex = new Map(tileSet.pages.map((page) => [page.pageIndex, page]));
    const points: SellingPointDraft[] = [];
    const seen = new Set<string>();
    for (const point of parsed.points) {
      const page = point.sourcePageIndex === null ? tileSet.pages[0] : pageByIndex.get(point.sourcePageIndex);
      const draft = normalizeSellingPointDraft({
        text: point.text,
        kind: !hasDetailPage && point.kind === 'claim' ? 'usage' : point.kind,
        sourceImageId: page?.imageAssetId ?? analysis.sourceImageIds[0] ?? null,
        sourceLabel: page ? `${page.filename}${point.tileRefs.length ? ` · 切片 ${point.tileRefs.join('、')}` : ''}` : '',
        evidenceRefs: page ? [{
          imageId: page.imageAssetId,
          label: page.filename,
          locator: point.tileRefs.join('、'),
        }] : [],
        selected: true,
      });
      if (!draft) continue;
      const key = draft.text.replace(/\s/g, '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      points.push(draft);
    }
    if (points.length === 0) throw new Error('没有从素材中识别到可用卖点，请换一张更清晰的图片');

    markAnalysisSucceeded(db, {
      analysisId: analysis.id,
      productName: parsed.productName || '',
      appearance: parsed.appearance || parsed.sceneClues || '',
      sceneClues: parsed.sceneClues || '',
      suggestedModel: parsed.suggestedModel,
      points,
      raw,
      providerId: provider.id,
      model: analysis.model || provider.model || '',
      activate: input.activate,
    });
    return getAnalysis(db, analysis.id)!;
  } catch (error) {
    const diagnostic = providerErrorDiagnostic(error);
    const aborted = error instanceof Error && error.name === 'AbortError';
    writeLog({
      projectId: analysis.projectId,
      level: 'warn',
      message: `一键成片素材分析未完成（${aborted ? '已取消' : '失败'}；方向=${diagnostic.direction}；类别=${diagnostic.category}；诊断码=${diagnostic.code}）`,
    });
    markAnalysisFailed(db, {
      analysisId: analysis.id,
      code: aborted ? 'aborted' : diagnostic.category === 'unknown' ? 'analysis_failed' : diagnostic.code,
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
