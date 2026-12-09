'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useOnViewportChange } from '@xyflow/react';
import {
  QINIU_KLING_4_PORTRAIT,
  qiniuKling4PortraitResolution,
} from '@/lib/company-qiniu-kling-4';
import type { CanvasCapabilityParameter } from '@/lib/creative-canvas/capabilities';
import {
  CANVAS_RATIO_PARAMETER_KEYS,
  canvasAspectRatioLabel,
  canvasDurationSelection,
  canvasResolutionLabel,
  canvasSpecPopoverPosition,
} from '@/lib/creative-canvas/generation-spec';
import {
  canvasParameterOptions,
  updateCanvasParameter,
} from '@/lib/creative-canvas/unified-image-options';
import type { CanvasGenerationMode } from '@/lib/creative-canvas/types';
import type { CanvasModelCapabilityDto } from './node-context';

type ParameterValues = Record<string, string | number | boolean>;

const INTERNAL_PARAMETER_KEYS = new Set(['draftAssetId', 'directResolution']);
const BASIC_PARAMETER_KEYS = new Set([
  'durationSec',
  'resolution',
  'withAudio',
  'generationStage',
  ...CANVAS_RATIO_PARAMETER_KEYS,
]);

function parameterAppliesToMode(parameter: CanvasCapabilityParameter, mode: CanvasGenerationMode): boolean {
  return !parameter.modes || parameter.modes.includes(mode);
}

function ratioFrameSize(ratio: string): { width: number; height: number; dashed: boolean } {
  if (ratio === 'adaptive') return { width: 20, height: 16, dashed: true };
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio);
  if (!match) return { width: 20, height: 20, dashed: false };
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!width || !height) return { width: 20, height: 20, dashed: false };
  return width >= height
    ? { width: 24, height: Math.max(8, Math.round(24 * height / width)), dashed: false }
    : { width: Math.max(8, Math.round(18 * width / height)), height: 18, dashed: false };
}

function displayOptionLabel(parameter: CanvasCapabilityParameter, value: string): string {
  if (value === 'gateway-default') return '网关默认';
  if (parameter.key === 'resolution') return canvasResolutionLabel(value);
  if (CANVAS_RATIO_PARAMETER_KEYS.has(parameter.key)) return canvasAspectRatioLabel(value);
  if (parameter.key === 'outputFormat') return value.toUpperCase();
  return value;
}

function lockedResolution(
  capability: CanvasModelCapabilityDto,
  mode: CanvasGenerationMode,
  parameters: ParameterValues,
): string | null {
  const stage = String(parameters.generationStage ?? '');
  if (stage === 'draft') return '480p';
  if (stage === 'final-from-draft') return '1080p';
  return qiniuKling4PortraitResolution(capability, mode, parameters);
}

function WithLockedResolution({
  capability,
  mode,
  parameters,
}: {
  capability: CanvasModelCapabilityDto;
  mode: CanvasGenerationMode;
  parameters: ParameterValues;
}): ParameterValues {
  const locked = lockedResolution(capability, mode, parameters);
  return locked ? { ...parameters, resolution: locked } : parameters;
}

function RatioField({
  capability,
  parameter,
  parameters,
  onChange,
}: {
  capability: CanvasModelCapabilityDto;
  parameter: CanvasCapabilityParameter;
  parameters: ParameterValues;
  onChange: (next: ParameterValues) => void;
}) {
  const options = canvasParameterOptions(
    capability.key,
    parameter.key,
    parameter.options,
    parameters,
    capability,
  );
  const raw = String(parameters[parameter.key] ?? parameter.default ?? options[0] ?? '');
  const selected = options.includes(raw) ? raw : options[0] ?? raw;
  return (
    <fieldset className="sc-canvas-spec-fieldset" data-testid="ratio-control">
      <legend>{parameter.label}</legend>
      <div className="sc-canvas-ratio-grid">
        {options.map((option) => {
          const frame = ratioFrameSize(option);
          const label = displayOptionLabel(parameter, option);
          return (
            <button
              key={option}
              type="button"
              className="sc-canvas-ratio-option"
              data-testid={`ratio-option-${option}`}
              aria-label={`比例 ${label}`}
              aria-pressed={selected === option}
              title={label}
              onClick={() => {
                const next = parameter.key === 'aspectRatio'
                  ? updateCanvasParameter(capability.key, parameters, 'aspectRatio', option, capability)
                  : { ...parameters, [parameter.key]: option };
                onChange(next);
              }}
            >
              <span className="sc-canvas-ratio-glyph-box" aria-hidden="true">
                <span
                  className={`sc-canvas-ratio-glyph ${frame.dashed ? 'sc-canvas-ratio-glyph-dashed' : ''}`}
                  style={{ width: frame.width, height: frame.height }}
                />
              </span>
              <span>{label}</span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

function ResolutionField({
  capability,
  parameter,
  parameters,
  mode,
  locked,
  onChange,
}: {
  capability: CanvasModelCapabilityDto;
  parameter: CanvasCapabilityParameter;
  parameters: ParameterValues;
  mode: CanvasGenerationMode;
  locked: string | null;
  onChange: (next: ParameterValues) => void;
}) {
  const portrait = qiniuKling4PortraitResolution(capability, mode, parameters) !== null;
  const options = portrait
    ? [QINIU_KLING_4_PORTRAIT.resolution]
    : canvasParameterOptions(capability.key, parameter.key, parameter.options, parameters, capability);
  const raw = String(parameters.resolution ?? parameter.default ?? options[0] ?? '');
  const selected = locked ?? (options.includes(raw) ? raw : options[0] ?? raw);
  const disabled = Boolean(locked || portrait);
  return (
    <fieldset className="sc-canvas-spec-fieldset" data-testid="resolution-control">
      <legend>{parameter.label}</legend>
      <div className="sc-canvas-spec-segments sc-canvas-resolution-segments">
        {options.map((option) => {
          const label = displayOptionLabel(parameter, option);
          return (
            <button
              key={option}
              type="button"
              className="sc-canvas-spec-segment"
              data-testid={`resolution-option-${option}`}
              aria-label={`清晰度 ${label}`}
              aria-pressed={selected === option}
              disabled={disabled}
              title={disabled ? (locked ? `当前阶段锁定 ${canvasResolutionLabel(locked)}` : '当前比例锁定 1080P') : label}
              onClick={() => onChange(updateCanvasParameter(
                capability.key,
                parameters,
                'resolution',
                option,
                capability,
              ))}
            >
              {label}
            </button>
          );
        })}
      </div>
      {locked ? (
        <p className="sc-canvas-spec-note">
          {locked === '480p' ? '先出样片阶段锁定 480P' : '固定样片转正式锁定 1080P'}
        </p>
      ) : null}
    </fieldset>
  );
}

function DurationField({
  parameter,
  mode,
  parameters,
  onChange,
}: {
  parameter: CanvasCapabilityParameter;
  mode: CanvasGenerationMode;
  parameters: ParameterValues;
  onChange: (next: ParameterValues) => void;
}) {
  const selection = canvasDurationSelection(parameter, mode, parameters[parameter.key]);
  const [draft, setDraft] = useState(selection?.value ?? '');
  const draftRef = useRef(draft);
  const draggingRef = useRef(false);
  const externalValue = selection?.value ?? '';

  useEffect(() => {
    if (draggingRef.current || draftRef.current === externalValue) return;
    draftRef.current = externalValue;
    setDraft(externalValue);
  }, [externalValue]);

  if (!selection) return null;
  const commit = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const seconds = Number(draftRef.current);
    if (!Number.isSafeInteger(seconds)) return;
    onChange({
      ...parameters,
      [parameter.key]: selection.control.valueType === 'string' ? String(seconds) : seconds,
    });
  };
  const setDraftValue = (value: string) => {
    draftRef.current = value;
    setDraft(value);
  };
  return (
    <fieldset className="sc-canvas-spec-fieldset" data-testid="duration-control">
      <legend className="flex items-center justify-between gap-2">
        <span>{parameter.label}</span>
        <span className="sc-canvas-duration-value" data-testid="duration-value">{draft}s</span>
      </legend>
      {selection.control.kind === 'slider' ? (
        <div className="sc-canvas-duration-slider">
          <input
            type="range"
            aria-label={parameter.label}
            data-testid="duration-slider"
            min={selection.control.min}
            max={selection.control.max}
            step={1}
            value={Number(draft)}
            onPointerDown={() => { draggingRef.current = true; }}
            onPointerUp={commit}
            onPointerCancel={commit}
            onKeyDown={() => { draggingRef.current = true; }}
            onKeyUp={commit}
            onBlur={commit}
            onChange={(event) => setDraftValue(event.target.value)}
          />
          <div className="sc-canvas-duration-ticks" aria-hidden="true">
            <span>{selection.control.min}s</span>
            <span>{selection.control.max}s</span>
          </div>
        </div>
      ) : (
        <div
          className={`sc-canvas-spec-segments ${selection.control.options.length <= 3 ? 'sc-canvas-spec-segments-equal' : 'sc-canvas-spec-segments-wrap'}`}
        >
          {selection.control.options.map((option) => (
            <button
              key={option.value}
              type="button"
              className="sc-canvas-spec-segment tnum"
              data-testid={`duration-option-${option.value}`}
              aria-pressed={draft === option.value}
              onClick={() => {
                draggingRef.current = false;
                setDraftValue(option.value);
                onChange({
                  ...parameters,
                  [parameter.key]: selection.control.valueType === 'string'
                    ? option.value
                    : Number(option.value),
                });
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
    </fieldset>
  );
}

function AudioField({
  parameter,
  parameters,
  onChange,
}: {
  parameter: CanvasCapabilityParameter;
  parameters: ParameterValues;
  onChange: (next: ParameterValues) => void;
}) {
  const enabled = parameters.withAudio === undefined
    ? Boolean(parameter.default)
    : parameters.withAudio === true;
  return (
    <fieldset className="sc-canvas-spec-fieldset" data-testid="audio-control">
      <legend>{parameter.label}</legend>
      <div className="sc-canvas-spec-segments sc-canvas-spec-segments-equal">
        <button
          type="button"
          className="sc-canvas-spec-segment"
          data-testid="audio-enabled"
          aria-pressed={enabled}
          onClick={() => onChange({ ...parameters, withAudio: true })}
        >
          开启
        </button>
        <button
          type="button"
          className="sc-canvas-spec-segment"
          data-testid="audio-disabled"
          aria-pressed={!enabled}
          onClick={() => onChange({ ...parameters, withAudio: false })}
        >
          关闭
        </button>
      </div>
    </fieldset>
  );
}

function VariantField({
  variantCount,
  onChange,
}: {
  variantCount: 1 | 2 | 4;
  onChange: (value: 1 | 2 | 4) => void;
}) {
  return (
    <fieldset className="sc-canvas-spec-fieldset" data-testid="variant-count">
      <legend>生成数量</legend>
      <div className="sc-canvas-spec-segments sc-canvas-spec-segments-equal">
        {([1, 2, 4] as const).map((count) => (
          <button
            key={count}
            type="button"
            className="sc-canvas-spec-segment tnum"
            aria-label={`生成 ${count} 个变体`}
            aria-pressed={variantCount === count}
            onClick={() => onChange(count)}
          >
            {count}个
          </button>
        ))}
      </div>
    </fieldset>
  );
}

function AdvancedParameterField({
  parameter,
  parameters,
  onChange,
}: {
  parameter: CanvasCapabilityParameter;
  parameters: ParameterValues;
  onChange: (next: ParameterValues) => void;
}) {
  const value = parameters[parameter.key] ?? parameter.default;
  if (parameter.type === 'boolean') {
    const checked = Boolean(value);
    return (
      <button
        type="button"
        className="sc-canvas-advanced-toggle"
        role="switch"
        aria-checked={checked}
        data-testid={`advanced-${parameter.key}`}
        onClick={() => onChange({ ...parameters, [parameter.key]: !checked })}
      >
        <span>{parameter.label}</span>
        <span className={`sc-canvas-advanced-switch ${checked ? 'sc-canvas-advanced-switch-on' : ''}`} aria-hidden="true">
          <span />
        </span>
      </button>
    );
  }
  if (parameter.type === 'enum') {
    const options = parameter.options ?? [];
    const selected = String(value ?? options[0] ?? '');
    return (
      <fieldset className="sc-canvas-spec-fieldset">
        <legend>{parameter.label}</legend>
        <div className={`sc-canvas-spec-segments ${options.length <= 3 ? 'sc-canvas-spec-segments-equal' : 'sc-canvas-spec-segments-wrap'}`}>
          {options.map((option) => (
            <button
              key={option}
              type="button"
              className="sc-canvas-spec-segment"
              data-testid={`advanced-${parameter.key}-${option}`}
              aria-pressed={selected === option}
              onClick={() => onChange({ ...parameters, [parameter.key]: option })}
            >
              {displayOptionLabel(parameter, option)}
            </button>
          ))}
        </div>
      </fieldset>
    );
  }
  return (
    <label className="sc-canvas-advanced-input">
      <span>{parameter.label}</span>
      <input
        type={parameter.type === 'integer' || parameter.type === 'number' ? 'number' : 'text'}
        min={parameter.min}
        max={parameter.max}
        step={parameter.type === 'integer' ? 1 : parameter.type === 'number' ? 'any' : undefined}
        value={String(value ?? '')}
        onChange={(event) => {
          const raw = parameter.type === 'integer' || parameter.type === 'number'
            ? Number(event.target.value)
            : event.target.value;
          if (parameter.type === 'number' && !Number.isFinite(raw as number)) return;
          onChange({ ...parameters, [parameter.key]: raw });
        }}
      />
    </label>
  );
}

export interface GenerationSpecPopoverProps {
  capability: CanvasModelCapabilityDto;
  mode: CanvasGenerationMode;
  parameters: ParameterValues;
  variantCount: 1 | 2 | 4;
  modeHint?: string;
  open: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onChangeParameters: (next: ParameterValues) => void;
  onChangeVariantCount: (value: 1 | 2 | 4) => void;
  onConvertLegacyMode: () => void;
}

export function GenerationSpecPopover({
  capability,
  mode,
  parameters,
  variantCount,
  modeHint,
  open,
  triggerRef,
  onClose,
  onChangeParameters,
  onChangeVariantCount,
  onConvertLegacyMode,
}: GenerationSpecPopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const effectiveParameters = useMemo(
    () => WithLockedResolution({ capability, mode, parameters }),
    [capability, mode, parameters],
  );
  const stage = String(parameters.generationStage ?? '');
  const locked = lockedResolution(capability, mode, parameters);
  const visibleParameters = capability.parameters.filter((parameter) => {
    if (INTERNAL_PARAMETER_KEYS.has(parameter.key)) return false;
    if (!parameterAppliesToMode(parameter, mode)) return false;
    if (stage === 'final-from-draft'
      && !['resolution', ...(capability.providerKind === 'company' ? [] : ['outputFormat', 'watermark'])].includes(parameter.key)) {
      return false;
    }
    if (capability.providerKind === 'company' && ['outputFormat', 'watermark'].includes(parameter.key)) return false;
    return true;
  });
  const ratioParameter = visibleParameters.find((parameter) => CANVAS_RATIO_PARAMETER_KEYS.has(parameter.key));
  const resolutionParameter = visibleParameters.find((parameter) => parameter.key === 'resolution');
  const durationParameter = visibleParameters.find((parameter) => parameter.key === 'durationSec');
  const audioParameter = visibleParameters.find((parameter) => parameter.key === 'withAudio');
  const draftParameter = capability.parameters.find((parameter) => parameter.key === 'generationStage');
  const advancedParameters = visibleParameters.filter((parameter) => !BASIC_PARAMETER_KEYS.has(parameter.key));

  const position = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover?.matches(':popover-open')) return;
    const anchorRect = trigger.getBoundingClientRect();
    // scrollHeight 已包含被裁掉的内容。解除高度限制会把正在滚动的面板重置到顶部。
    const panelHeight = popover.scrollHeight + (popover.offsetHeight - popover.clientHeight);
    const panelWidth = popover.getBoundingClientRect().width;
    const placement = canvasSpecPopoverPosition({
      anchor: { top: anchorRect.top, left: anchorRect.left, width: anchorRect.width, height: anchorRect.height },
      panel: { width: panelWidth, height: panelHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    });
    Object.assign(popover.style, {
      position: 'fixed',
      inset: 'auto',
      margin: '0',
      left: `${placement.left}px`,
      top: `${placement.top}px`,
      maxHeight: `${placement.maxHeight}px`,
      visibility: 'visible',
    });
    popover.dataset.placement = placement.placement;
  }, [triggerRef]);

  useOnViewportChange({ onChange: position });

  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return undefined;
    if (!open) {
      if (popover.matches(':popover-open')) popover.hidePopover();
      return undefined;
    }
    popover.style.visibility = 'hidden';
    if (!popover.matches(':popover-open')) popover.showPopover();
    const frame = window.requestAnimationFrame(position);
    return () => window.cancelAnimationFrame(frame);
  }, [open, position]);

  useLayoutEffect(() => {
    if (!open) return;
    position();
  });

  useEffect(() => {
    if (!open) return undefined;
    const popover = popoverRef.current;
    if (!popover) return undefined;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popover.contains(target) || triggerRef.current?.contains(target)) return;
      onClose();
    };
    const scopeKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (!popover.contains(event.target as Node)) {
        // 全局 pointerup 会 blur 按钮，下一次按键可能直接发给 body。
        event.stopPropagation();
      }
    };
    const onAncestorScroll = (event: Event) => {
      const target = event.target;
      if (target === window || (target instanceof Node && target.contains(triggerRef.current))) position();
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(popover);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', scopeKeyDown, true);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', onAncestorScroll, true);
    return () => {
      observer?.disconnect();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', scopeKeyDown, true);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', onAncestorScroll, true);
    };
  }, [onClose, open, position, triggerRef]);

  useEffect(() => () => {
    const popover = popoverRef.current;
    if (popover?.matches(':popover-open')) popover.hidePopover();
  }, []);

  const setDraftStage = (draft: boolean) => {
    const next: ParameterValues = { ...parameters, generationStage: draft ? 'draft' : 'direct' };
    if (!draft) next.resolution = String(parameters.directResolution ?? '1080p');
    else {
      if (stage !== 'draft') next.directResolution = String(parameters.resolution ?? '1080p');
      next.resolution = '480p';
    }
    delete next.draftAssetId;
    onChangeParameters(next);
  };

  return (
    <div
      ref={popoverRef}
      popover="manual"
      role="dialog"
      aria-label="生成规格"
      className="sc-canvas-spec-popover nodrag nowheel"
      data-testid="spec-popover"
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="sc-canvas-spec-heading">
        <strong>生成规格</strong>
        <span>{capability.displayName}</span>
      </div>
      {capability.legacyModes?.includes(mode) ? (
        <div className="sc-canvas-spec-notice">
          <span>当前模式保留旧图兼容。</span>
          <button type="button" data-testid="convert-legacy-mode" onClick={onConvertLegacyMode}>
            转换为全能参考
          </button>
        </div>
      ) : null}
      {ratioParameter ? (
        <RatioField
          capability={capability}
          parameter={ratioParameter}
          parameters={effectiveParameters}
          onChange={onChangeParameters}
        />
      ) : null}
      {resolutionParameter ? (
        <ResolutionField
          capability={capability}
          parameter={resolutionParameter}
          parameters={effectiveParameters}
          mode={mode}
          locked={locked}
          onChange={onChangeParameters}
        />
      ) : null}
      {durationParameter ? (
        <DurationField
          parameter={durationParameter}
          mode={mode}
          parameters={effectiveParameters}
          onChange={onChangeParameters}
        />
      ) : null}
      {audioParameter ? (
        <AudioField parameter={audioParameter} parameters={parameters} onChange={onChangeParameters} />
      ) : null}
      <VariantField variantCount={variantCount} onChange={onChangeVariantCount} />
      {(draftParameter && stage !== 'final-from-draft') || advancedParameters.length > 0 ? (
        <div className="sc-canvas-spec-advanced">
          <div className="sc-canvas-spec-divider" />
          <div className="sc-canvas-spec-advanced-title">高级选项</div>
          {stage === 'final-from-draft' ? (
            <p className="sc-canvas-spec-note">固定样片转正式 · 1080P</p>
          ) : null}
          {draftParameter && stage !== 'final-from-draft' ? (
            <button
              type="button"
              className="sc-canvas-advanced-toggle"
              role="switch"
              aria-checked={stage === 'draft'}
              data-testid="draft-stage-toggle"
              onClick={() => setDraftStage(stage !== 'draft')}
            >
              <span>先出样片 480P</span>
              <span className={`sc-canvas-advanced-switch ${stage === 'draft' ? 'sc-canvas-advanced-switch-on' : ''}`} aria-hidden="true">
                <span />
              </span>
            </button>
          ) : null}
          {advancedParameters.map((parameter) => (
            <AdvancedParameterField
              key={parameter.key}
              parameter={parameter}
              parameters={parameters}
              onChange={onChangeParameters}
            />
          ))}
        </div>
      ) : null}
      {modeHint ? <p className="sc-canvas-spec-mode-hint">{modeHint}</p> : null}
    </div>
  );
}
