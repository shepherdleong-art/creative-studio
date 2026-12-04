import { OUTPUT_PRESETS, type OutputPresetId, type TextStyle } from './cover-types.ts';

export interface SubtitleOverflowCue {
  id: string;
  text: string;
}

export interface MeasureSubtitleOverflowOptions {
  ensureFont?: (fontFamily: string) => Promise<unknown>;
}

export function subtitleOverflowIds(
  cues: readonly SubtitleOverflowCue[],
  measuredWidths: ReadonlyMap<string, number>,
  safeWidthPx: number,
): string[] {
  return cues.flatMap((cue) => {
    const width = measuredWidths.get(cue.id);
    return width != null && width > safeWidthPx ? [cue.id] : [];
  });
}

export function textStyleFont(style: TextStyle): string {
  return `${style.italic ? 'italic ' : ''}${style.fontSizePx * style.scale}px ${JSON.stringify(style.fontFamily)}`;
}

function colorWithOpacity(color: string, opacity: number) {
  if (/^#[0-9a-f]{6}$/i.test(color)) {
    const alpha = Math.round(Math.max(0, Math.min(1, opacity)) * 255).toString(16).padStart(2, '0');
    return `${color}${alpha}`;
  }
  return color;
}

export function drawText(ctx: CanvasRenderingContext2D, text: string, style: TextStyle) {
  ctx.save();
  ctx.font = textStyleFont(style);
  ctx.textAlign = style.align;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = style.color;
  const x = style.x * ctx.canvas.width;
  const y = style.y * ctx.canvas.height;
  if (style.shadow.enabled) {
    const radians = style.shadow.angleDeg * Math.PI / 180;
    ctx.shadowColor = colorWithOpacity(style.shadow.color, style.shadow.opacity);
    ctx.shadowBlur = style.shadow.blurPx;
    ctx.shadowOffsetX = Math.cos(radians) * style.shadow.distancePx;
    ctx.shadowOffsetY = Math.sin(radians) * style.shadow.distancePx;
  }
  if (style.stroke.enabled && style.stroke.widthPx > 0) {
    ctx.lineJoin = 'round';
    ctx.lineWidth = style.stroke.widthPx * 2;
    ctx.strokeStyle = style.stroke.color;
    ctx.strokeText(text, x, y);
  }
  ctx.fillText(text, x, y);
  ctx.restore();
}

function canvasFor(preset: OutputPresetId) {
  const canvas = document.createElement('canvas');
  canvas.width = OUTPUT_PRESETS[preset].width;
  canvas.height = OUTPUT_PRESETS[preset].height;
  return canvas;
}

function renderedAlphaWidth(canvas: HTMLCanvasElement): number {
  const context = canvas.getContext('2d');
  if (!context) return 0;
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  let minX = canvas.width;
  let maxX = -1;
  for (let y = 0; y < canvas.height; y += 1) {
    for (let x = 0; x < canvas.width; x += 1) {
      if (pixels[(y * canvas.width + x) * 4 + 3] > 0) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
      }
    }
  }
  return maxX < minX ? 0 : maxX - minX + 1;
}

function renderSingleTextWidth(canvas: HTMLCanvasElement, text: string, style: TextStyle): number {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('浏览器 Canvas 不可用');
  context.clearRect(0, 0, canvas.width, canvas.height);
  drawText(context, text, style);
  return renderedAlphaWidth(canvas);
}

/** 使用与导出 PNG 相同的画布尺寸、字体和 alpha 边界，分批读像素以免阻塞时间轴。 */
export async function measureSubtitleOverflowWidths(
  cues: readonly SubtitleOverflowCue[],
  preset: OutputPresetId,
  style: TextStyle,
  signal: AbortSignal,
  options: MeasureSubtitleOverflowOptions = {},
) {
  const overflow = new Map<string, number>();
  if (!cues.length) return overflow;
  if (options.ensureFont) await options.ensureFont(style.fontFamily);
  await document.fonts.ready;
  signal.throwIfAborted();
  const canvas = canvasFor(preset);
  let started = performance.now();
  for (const cue of cues) {
    signal.throwIfAborted();
    const width = renderSingleTextWidth(canvas, cue.text, style);
    if (width > style.boxWidthPx) overflow.set(cue.id, width);
    if (performance.now() - started >= 12) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      started = performance.now();
    }
  }
  return overflow;
}

export function measureSingleLineText(ctx: CanvasRenderingContext2D, text: string, style: TextStyle): number {
  ctx.font = textStyleFont(style);
  ctx.textAlign = style.align;
  const metrics = ctx.measureText(text);
  const inkLeft = Number.isFinite(metrics.actualBoundingBoxLeft) ? Math.max(0, metrics.actualBoundingBoxLeft) : 0;
  const inkRight = Number.isFinite(metrics.actualBoundingBoxRight) ? Math.max(0, metrics.actualBoundingBoxRight) : 0;
  const inkWidth = style.align === 'center' ? Math.max(inkLeft, inkRight) * 2 : inkLeft + inkRight;
  const shadowOffsetX = style.shadow.enabled
    ? Math.abs(Math.cos(style.shadow.angleDeg * Math.PI / 180) * style.shadow.distancePx)
    : 0;
  return Math.max(metrics.width, inkWidth)
    + (style.stroke.enabled ? style.stroke.widthPx * 2 : 0)
    + (style.shadow.enabled ? style.shadow.blurPx * 2 + shadowOffsetX : 0);
}
