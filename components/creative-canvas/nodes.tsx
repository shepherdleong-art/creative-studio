'use client';

/**
 * 四类画布节点。运行投影只通过 useNodeRuntime 订阅，任务轮询不会重渲染未变化的节点，
 * 也不会把正在输入的文本框替换掉。
 */

import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Handle, NodeResizeControl, Position, ResizeControlVariant, useOnViewportChange, type NodeProps } from '@xyflow/react';
import { CANVAS_DRAFT_FINAL_HANDLE, resolveCanvasMentions } from '@/lib/creative-canvas/graph';
import { normalizeCanvasParameterValue } from '@/lib/creative-canvas/capabilities';
import { kling4CanvasAspectRatio, QINIU_KLING_4_PROVIDER_ID, QINIU_KLING_4_PORTRAIT } from '@/lib/company-qiniu-kling-4';
import {
  filterMentionCandidates,
  findActiveMentionQuery,
  replaceMentionWithLabel,
  type MentionCandidate,
  type MentionQuery,
} from '@/lib/creative-canvas/mention-completion';
import { nodeKindSpec } from '@/lib/creative-canvas/node-kinds';
import { canvasModelOptions } from '@/lib/creative-canvas/model-options';
import {
  canvasParameterOptions,
  updateCanvasParameter,
} from '@/lib/creative-canvas/unified-image-options';
import type { CanvasGenerationMode, CanvasNodeKind, CanvasReferenceSlot } from '@/lib/creative-canvas/types';
import { canvasApi, canvasAssetThumbnailUrl, canvasAssetUrl } from './api';
import type { CanvasFlowNode, CanvasEditorController } from './editor-store';
import { useNodeRuntime } from './runtime-store';
import { CanvasNodeContext } from './node-context';
import {
  useCanvasConnectionIntentForNode,
  type CanvasConnectionIntent,
} from './connection-intent-store';
import { useNodeTextField } from './use-node-text-field';
import { DraftActions } from './DraftActions';
import { AssetLightbox } from './AssetLightbox';
import { pauseAllMediaExcept, registerMedia, unregisterMedia } from './media-registry';

export const CANVAS_NODE_TYPES = {
  material: 'material',
  prompt: 'prompt',
  'image-generation': 'image-generation',
  'video-generation': 'video-generation',
} as const;

function useController(): CanvasEditorController {
  const context = useContext(CanvasNodeContext);
  if (!context) throw new Error('画布节点必须在 CanvasNodeContext 内使用');
  return context.controller;
}

function useConnectionIntent(nodeId: string): CanvasConnectionIntent | null {
  const context = useContext(CanvasNodeContext);
  if (!context) throw new Error('画布节点必须在 CanvasNodeContext 内使用');
  return useCanvasConnectionIntentForNode(context.connectionIntent, nodeId);
}

function ConnectPort({
  nodeId,
  type,
  position,
}: {
  nodeId: string;
  type: 'source' | 'target';
  position: Position;
}) {
  const context = useContext(CanvasNodeContext);
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const pointerMovedRef = useRef(false);
  return (
    <Handle
      type={type}
      position={position}
      className={`sc-canvas-port sc-canvas-port-${type}`}
      data-connect-port={type}
      data-testid={`connection-handle-${type}`}
      onPointerDown={(event) => {
        pointerStartRef.current = { x: event.clientX, y: event.clientY };
        pointerMovedRef.current = false;
      }}
      onPointerMove={(event) => {
        const start = pointerStartRef.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 6) {
          pointerMovedRef.current = true;
        }
      }}
      onClickCapture={(event) => {
        if (type !== 'source' || pointerMovedRef.current) return;
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation();
        context?.openCreateMenuFromPort(nodeId, { x: event.clientX, y: event.clientY });
      }}
    >
      <span className="sc-canvas-port-glyph" aria-hidden="true">+</span>
    </Handle>
  );
}

function ConnectionIntentBadge({ intent }: { intent: CanvasConnectionIntent | null }) {
  if (!intent || intent.status !== 'valid') return null;
  return (
    <span className="sc-canvas-connect-badge" data-testid="connect-target-hint">
      {intent.hint}
    </span>
  );
}

function connectionIntentClasses(intent: CanvasConnectionIntent | null): string[] {
  return [
    intent?.status === 'valid' ? 'sc-canvas-connect-valid' : '',
    intent?.status === 'invalid' ? 'sc-canvas-connect-invalid' : '',
  ].filter(Boolean);
}

/**
 * 节点文本输入统一走 useNodeTextField：聚焦期间本地草稿驱动，不经受控往返，
 * 中文组合输入与逐键性能问题在 hook 内根治（见 use-node-text-field.ts）。
 */

function DragHandle() {
  return (
    <span className="sc-canvas-drag-handle" data-testid="node-drag-handle" aria-hidden="true">⠿</span>
  );
}

/** 节点自由调整宽高：四角双轴拉伸，右缘改宽、底缘改高；尺寸随图保存。 */
const RESIZE_CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const;

function NodeSizeControls({ kind, selected }: { kind: CanvasNodeKind; selected?: boolean }) {
  const controller = useController();
  if (!selected) return null;
  const minWidth = nodeKindSpec(kind).defaultWidth;
  return (
    <>
      {RESIZE_CORNERS.map((position) => (
        <NodeResizeControl
          key={position}
          position={position}
          variant={ResizeControlVariant.Handle}
          keepAspectRatio={kind === 'material'}
          minHeight={120}
          maxHeight={2000}
          minWidth={minWidth}
          maxWidth={720}
          onResizeStart={controller.onNodeResizeStart}
          style={{ width: 14, height: 14 }}
        />
      ))}
      <NodeResizeControl
        position="right"
        variant={ResizeControlVariant.Line}
        resizeDirection="horizontal"
        minWidth={minWidth}
        maxWidth={720}
        onResizeStart={controller.onNodeResizeStart}
        /* 拖条整体放在节点外侧（left:100% 起向外），加宽热区也不遮挡节点内按钮 */
        style={{ border: 'none', width: 10, transform: 'translate(0, 0)', cursor: 'ew-resize' }}
      />
      <NodeResizeControl
        position="bottom"
        variant={ResizeControlVariant.Line}
        resizeDirection={kind === 'material' ? undefined : 'vertical'}
        keepAspectRatio={kind === 'material'}
        minWidth={minWidth}
        maxWidth={720}
        minHeight={120}
        maxHeight={2000}
        onResizeStart={controller.onNodeResizeStart}
        style={{ border: 'none', height: 10, transform: 'translate(0, 0)', cursor: 'ns-resize' }}
      />
    </>
  );
}

/**
 * 种类图标：彩色小图标强化节点类型识别（颜色走设计令牌），
 * 形状对应注册表 iconKey。素材节点另保留动态媒体类型徽章。
 */
function KindIcon({ iconKey }: { iconKey: 'material' | 'prompt' | 'image' | 'video' }) {
  const config = {
    material: {
      color: 'var(--color-ink-secondary)', label: '素材',
      path: (<><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="8.5" cy="10" r="1.5" /><path d="m21 15-5-5L5 21" /></>),
    },
    prompt: {
      color: 'var(--color-accent)', label: '提示词',
      path: <path d="M4 6h16M4 12h10M4 18h7" />,
    },
    image: {
      color: 'var(--color-ok)', label: '图片生成',
      path: (<><path d="M15 4h-5l-2.5 3H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3.5L15 4z" /><circle cx="12" cy="13" r="3" /></>),
    },
    video: {
      color: 'var(--color-warn)', label: '视频生成',
      path: (<><rect x="2" y="5" width="20" height="14" rx="2" /><path d="m10 9 5 3-5 3V9z" /></>),
    },
  }[iconKey];
  return (
    <span className="sc-canvas-kind-icon" style={{ color: config.color }} title={config.label} aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {config.path}
      </svg>
    </span>
  );
}

function TitleEditor({ value, placeholder, onSave, onCancel }: {
  value: string;
  placeholder: string;
  onSave: (title: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const { field: ime } = useNodeTextField(draft, setDraft);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  return (
    <input
      ref={inputRef}
      className="nodrag sc-canvas-input min-w-0 w-full bg-transparent text-[13px] font-medium outline-none"
      {...ime}
      placeholder={placeholder}
      aria-label="节点名称"
      data-testid="node-title-input"
      onBlur={(event) => {
        ime.onBlur();
        if (!cancelled.current) onSave(event.currentTarget.value.trim() || value);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        // macOS 输入法确认候选时可能已清除 isComposing，229 仍表示组合按键。
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          cancelled.current = true;
          onCancel();
        }
      }}
    />
  );
}

function NodeTitle({ nodeId, value, placeholder }: { nodeId: string; value: string; placeholder: string }) {
  const context = useContext(CanvasNodeContext);
  if (!context) throw new Error('画布节点必须在 CanvasNodeContext 内使用');
  if (context.renamingNodeId === nodeId) {
    return <TitleEditor value={value} placeholder={placeholder} onCancel={context.finishRenaming} onSave={(title) => {
      if (title !== value) context.controller.updateNodeData(nodeId, { title });
      context.finishRenaming();
    }} />;
  }
  return <span className="sc-canvas-input min-w-0 w-full select-none truncate text-[13px] font-medium" title={value || placeholder} data-testid="node-title">{value || placeholder}</span>;
}

const STATUS_TEXT: Record<string, string> = {
  waiting_input: '等待上游',
  queued: '排队中',
  preparing: '准备中',
  submitting: '提交中',
  polling: '生成中',
  downloading: '下载保存中',
  download_failed: '下载失败',
  succeeded: '已完成',
  failed: '失败',
  blocked: '上游未完成',
  cancelled: '已停止',
  uncertain: '结果确认中',
  resume_pending: '待继续',
};

/**
 * 注册到媒体注册表的视频播放器：同一时刻只保留一个在播
 * （避免视口外视频持续解码），播放列表／候选列表后续复用同一机制。
 */
function RegisteredVideo({ nodeId, src, className, testId }: {
  nodeId: string;
  src: string;
  className: string;
  testId?: string;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    registerMedia(nodeId, element);
    return () => unregisterMedia(nodeId, element);
  }, [nodeId]);
  return (
    <video
      ref={ref}
      src={src}
      controls
      preload="metadata"
      className={className}
      {...(testId ? { 'data-testid': testId } : {})}
      onPlay={(event) => pauseAllMediaExcept(nodeId, event.currentTarget)}
    />
  );
}

function NodeStatus({ nodeId }: { nodeId: string }) {
  const controller = useController();
  const runtime = useNodeRuntime(controller.runtime, nodeId);
  const [busy, setBusy] = useState(false);
  // uncertain 核查的远端 ID 行内输入（null = 未展开）
  const [remoteIdInput, setRemoteIdInput] = useState<string | null>(null);
  if (!runtime?.activeTaskId && !runtime?.activeTaskError) return null;
  const phase = runtime.activeTaskPhase ?? 'queued';
  const taskId = runtime.activeTaskIdForCancel;
  const tone = phase === 'failed' || phase === 'download_failed' || phase === 'blocked'
    ? 'text-[var(--color-fail)]'
    : phase === 'uncertain'
      ? 'text-[var(--color-warn)]'
      : 'text-ink-secondary';

  const act = async (action: 'cancel' | 'download-retry' | 'resume' | 'reconcile', body?: unknown) => {
    if (!taskId) return;
    setBusy(true);
    try {
      await canvasApi.taskAction(taskId, action, body);
    } finally {
      setBusy(false);
    }
  };

  const submitRemoteId = () => {
    const providerTaskId = remoteIdInput?.trim();
    if (!providerTaskId) return;
    setRemoteIdInput(null);
    void act('reconcile', { outcome: 'remote_id', providerTaskId });
  };

  return (
    <div className={`mt-2 text-[11px] ${tone}`} data-canvas-status={phase}>
      {STATUS_TEXT[phase] ?? phase}
      {runtime.activeTaskError ? `：${runtime.activeTaskError}` : ''}
      {/* 并发多变体：多任务并存时按变体逐个显示阶段 */}
      {runtime.activeTasks.length > 1 ? (
        <div className="mt-1 flex flex-wrap items-center gap-1" data-testid="variant-status-row">
          {runtime.activeTasks.map((task) => (
            <span key={task.taskId} className="rounded bg-surface-subtle px-1.5 py-0.5 text-[10px]">
              #{task.variantIndex + 1} {STATUS_TEXT[task.phase] ?? task.phase}
            </span>
          ))}
        </div>
      ) : null}
      {taskId ? (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {phase === 'download_failed' ? (
            <button
              type="button"
              className="nodrag sc-canvas-button"
              data-testid="retry-download"
              disabled={busy}
              onClick={() => { void act('download-retry'); }}
            >
              重试下载
            </button>
          ) : null}
          {phase === 'uncertain' ? (
            <>
              <button
                type="button"
                className="nodrag sc-canvas-button"
                data-testid="reconcile-not-created"
                disabled={busy}
                onClick={() => { void act('reconcile', { outcome: 'not_created' }); }}
              >
                核查：远端未创建
              </button>
              <button
                type="button"
                className="nodrag sc-canvas-button"
                data-testid="reconcile-remote-id"
                disabled={busy}
                onClick={() => setRemoteIdInput(remoteIdInput === null ? '' : null)}
              >
                核查：填入远端 ID
              </button>
              {remoteIdInput !== null ? (
                <span className="flex items-center gap-1">
                  <input
                    className="nodrag sc-canvas-input w-36 text-[11px]"
                    placeholder="粘贴远端任务 ID"
                    value={remoteIdInput}
                    data-testid="reconcile-remote-id-input"
                    autoFocus
                    onChange={(event) => setRemoteIdInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') submitRemoteId();
                      if (event.key === 'Escape') setRemoteIdInput(null);
                    }}
                  />
                  <button
                    type="button"
                    className="nodrag sc-canvas-button"
                    data-testid="reconcile-remote-id-confirm"
                    disabled={busy || !remoteIdInput.trim()}
                    onClick={submitRemoteId}
                  >
                    确认
                  </button>
                </span>
              ) : null}
            </>
          ) : null}
          {phase === 'resume_pending' ? (
            <button
              type="button"
              className="nodrag sc-canvas-button"
              data-testid="resume-task"
              disabled={busy}
              onClick={() => { void act('resume'); }}
            >
              继续任务
            </button>
          ) : null}
          {['waiting_input', 'queued', 'preparing', 'polling', 'downloading'].includes(phase) ? (
            <button
              type="button"
              className="nodrag sc-canvas-button"
              data-testid="cancel-task"
              disabled={busy}
              onClick={() => { void act('cancel'); }}
            >
              停止后续生成
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export const MaterialNode = memo(function MaterialNode({ id, data, selected, positionAbsoluteX, positionAbsoluteY }: NodeProps<CanvasFlowNode>) {
  const controller = useController();
  const connectIntent = useConnectionIntent(id);
  const inputRef = useRef<HTMLInputElement>(null);
  const assetId = data.assetId ?? null;
  const mediaKind = data.mediaKind ?? 'image';
  const [busy, setBusy] = useState(false);
  const [zoomed, setZoomed] = useState(false);

  const onPick = useCallback(async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    await controller.uploadIntoNode(id, file);
    setBusy(false);
  }, [controller, id]);

  return (
    <div
      className={[
        'sc-canvas-node',
        'w-full',
        selected ? 'sc-canvas-node-selected' : '',
        ...connectionIntentClasses(connectIntent),
      ].filter(Boolean).join(' ')}
      data-node-kind="material"
      data-node-position={`${Math.round(positionAbsoluteX)},${Math.round(positionAbsoluteY)}`}
      data-connect-status={connectIntent?.status}
    >
      <ConnectionIntentBadge intent={connectIntent} />
      <NodeSizeControls kind="material" selected={selected} />
      <div className="sc-canvas-node-body nowheel">
        <div className="flex items-center justify-between gap-2">
          <DragHandle />
          <KindIcon iconKey="material" />
          <NodeTitle nodeId={id} value={String(data.title ?? '')} placeholder="素材名称" />
          {assetId ? (
            <span className="shrink-0 whitespace-nowrap rounded bg-surface-subtle px-1.5 py-0.5 text-[10px] text-ink-tertiary">
              {mediaKind === 'image' ? '图片' : mediaKind === 'video' ? '视频' : '音频'}
            </span>
          ) : null}
        </div>
        <div className="mt-2">
          {assetId ? (
            mediaKind === 'image' ? (
              <button
                type="button"
                aria-label="全屏查看图片"
                className="nodrag mx-auto block max-w-full cursor-zoom-in rounded-lg"
                onClick={() => setZoomed(true)}
              >
                <img
                  src={canvasAssetUrl(assetId)}
                  alt="素材"
                  loading="lazy"
                  decoding="async"
                  className="block h-auto max-h-80 w-auto max-w-full rounded-lg"
                  data-testid="material-image"
                />
              </button>
            ) : mediaKind === 'video' ? (
              <RegisteredVideo
                nodeId={id}
                src={canvasAssetUrl(assetId)}
                className="nodrag block w-full rounded-lg"
              />
            ) : (
              <audio src={canvasAssetUrl(assetId)} controls className="nodrag block w-full" />
            )
          ) : (
            <div className="flex h-20 items-center justify-center rounded-lg bg-surface-subtle px-2 text-center text-[11px] text-ink-tertiary">
              尚未导入素材（图片 / 视频 / 音频）
            </div>
          )}
        </div>
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            className="nodrag sc-canvas-button flex-1"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
            data-testid="material-upload"
          >
            {busy ? '导入中…' : assetId ? '替换素材' : '选择本地文件'}
          </button>
          {assetId ? (
            <a
              className="nodrag sc-canvas-button"
              href={`${canvasAssetUrl(assetId)}?download=1`}
              data-testid="download-material"
              download
            >
              下载
            </a>
          ) : null}
        </div>
        {mediaKind === 'video' && assetId ? <DraftActions nodeId={id} assetId={assetId} controller={controller} position={{ x: positionAbsoluteX + 340, y: positionAbsoluteY }} /> : null}
        {mediaKind === 'video' ? <NodeStatus nodeId={id} /> : null}
        <input
          ref={inputRef}
          type="file"
          accept="image/*,video/*,audio/*"
          className="hidden"
          data-testid="material-file-input"
          onChange={(event) => {
            void onPick(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
      </div>
      <ConnectPort nodeId={id} type="source" position={Position.Right} />
      <Handle type="source" id={CANVAS_DRAFT_FINAL_HANDLE} position={Position.Right} isConnectable={false} className="sc-canvas-port-hidden" style={{ opacity: 0, pointerEvents: 'none' }} />
      {/* 溯源连线的入口：生成节点物化结果时自动连到这里；素材节点本身不产生参考槽位 */}
      <ConnectPort nodeId={id} type="target" position={Position.Left} />
      {zoomed && assetId ? (
        <AssetLightbox
          assetId={assetId}
          mediaKind="image"
          onClose={() => setZoomed(false)}
          testId="material-lightbox"
        />
      ) : null}
    </div>
  );
});

export const PromptNode = memo(function PromptNode({ id, data, selected, positionAbsoluteX, positionAbsoluteY }: NodeProps<CanvasFlowNode>) {
  const connectIntent = useConnectionIntent(id);
  return (
    <div
      className={[
        'sc-canvas-node',
        'w-full',
        selected ? 'sc-canvas-node-selected' : '',
        ...connectionIntentClasses(connectIntent),
      ].filter(Boolean).join(' ')}
      data-node-kind="prompt"
      data-node-position={`${Math.round(positionAbsoluteX)},${Math.round(positionAbsoluteY)}`}
      data-connect-status={connectIntent?.status}
    >
      <ConnectionIntentBadge intent={connectIntent} />
      <NodeSizeControls kind="prompt" selected={selected} />
      <div className="sc-canvas-node-body nowheel">
        <div className="flex items-center gap-2">
          <DragHandle />
          <KindIcon iconKey="prompt" />
          <NodeTitle nodeId={id} value={String(data.title ?? '')} placeholder="提示词名称" />
        </div>
        <CanvasPromptInput nodeId={id} data={data} field="text" />
      </div>
      <ConnectPort nodeId={id} type="source" position={Position.Right} />
    </div>
  );
});

/** 模式在界面上用中文呈现：枚举值本身是合同常量，不直接暴露给用户。 */
const MODE_LABELS: Record<string, string> = {
  'text-to-image': '文生图',
  'image-to-image': '图生图',
  'text-to-video': '文生视频',
  'image-to-video': '图生视频（首帧／首尾帧）',
  'video-to-video': '视频生视频（参考视频）',
  'reference-to-video': '参考生成（参考图／音频）',
  'frames-to-video': '智能多帧',
  'video-edit': '智能编辑',
  'video-extend': '超长视频',
};

const REFERENCE_MODE_HINTS: Record<string, string> = {
  'image-to-video': '接两张图时按列表顺序作为首帧／尾帧（↑↓ 可调换）。',
  'video-to-video': '至少接 1 段参考视频（2–15 秒）；参考视频／音频经 COS 中转提交，需已配置 CREATIVE_STUDIO_COS_*。',
  'reference-to-video': '至少接 1 张参考图，可再加参考视频／音频；视频与音频经 COS 中转提交。',
  'frames-to-video': '至少接 2 张关键帧图，模型在帧间生成连续过渡。',
  'video-edit': '至少接 1 段参考视频，提示词需含编辑类指令（替换／删除／增加／修改…）。',
  'video-extend': '至少接 1 段参考视频，提示词需含延长类指令（向前／向后延长、续写…）。',
};

/** @ 补全候选：来源节点 + 展示所需的缩略图与类型。 */
interface MentionOption extends MentionCandidate {
  assetId: string | null;
  mediaKind: 'image' | 'video' | 'audio' | 'text';
  kindLabel: string;
}

/** 顶层浮窗避免提示词节点的滚动容器裁掉候选，同时跟随画布缩放与移动。 */
function CanvasMentionMenu({ inputRef, children }: {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  children: React.ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const position = useCallback(() => {
    const input = inputRef.current;
    const menu = menuRef.current;
    if (!input || !menu) return;
    const rect = input.getBoundingClientRect();
    const width = Math.min(rect.width, window.innerWidth - 16);
    const below = window.innerHeight - rect.bottom - 8;
    const above = rect.top - 8;
    const openBelow = below >= Math.min(220, menu.scrollHeight + 10) || below >= above;
    const height = Math.min(220, Math.max(40, openBelow ? below : above));
    Object.assign(menu.style, {
      width: `${width}px`, maxHeight: `${height}px`,
      left: `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`,
      top: openBelow ? `${rect.bottom + 4}px` : 'auto',
      bottom: openBelow ? 'auto' : `${window.innerHeight - rect.top + 4}px`,
    });
  }, [inputRef]);
  useOnViewportChange({ onChange: position });
  useLayoutEffect(() => {
    menuRef.current?.showPopover();
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [position, children]);
  return <div ref={menuRef} popover="manual" className="sc-canvas-mention-menu nodrag nowheel"
    style={{ position: 'fixed', right: 'auto', margin: 0 }} data-testid="mention-menu">{children}</div>;
}

/** 提示词节点与生成节点共用输入、IME 与 @ 补全，避免两个入口行为分叉。 */
function CanvasPromptInput({ nodeId, data, field }: {
  nodeId: string;
  data: CanvasFlowNode['data'];
  field: 'text' | 'prompt';
}) {
  const context = useContext(CanvasNodeContext);
  if (!context) throw new Error('画布节点必须在 CanvasNodeContext 内使用');
  const { controller, graph, resolveSourceAssetId } = context;
  const { field: ime, setValue } = useNodeTextField(String(data[field] ?? ''), useCallback(
    (next) => controller.updateNodeData(nodeId, { [field]: next }, { coalesce: `${field}:${nodeId}` }),
    [controller, nodeId, field],
  ));
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const selectionAfterMention = useRef<number | null>(null);
  useLayoutEffect(() => {
    const input = inputRef.current;
    const caret = selectionAfterMention.current;
    if (!input || caret === null) return;
    selectionAfterMention.current = null;
    input.focus();
    input.setSelectionRange(caret, caret);
  });
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mediaReferences = useMemo(
    () => field === 'prompt' ? (data.references ?? []).filter((slot) => slot.sourceKind !== 'text') : [],
    [data.references, field],
  );
  const attachedPromptReferences = useMemo(
    () => field === 'prompt' ? (data.references ?? []).filter((slot) => slot.sourceKind === 'text') : [],
    [data.references, field],
  );
  const mentionReferences = useMemo(
    () => field === 'prompt'
      ? (data.references ?? []).filter((slot) => slot.sourceKind !== 'text')
      : (data.references ?? []),
    [data.references, field],
  );
  const options = useMemo<MentionOption[]>(() => mentionReferences.flatMap((slot) => {
    const source = controller.nodes.find((candidate) => candidate.id === slot.sourceNodeId);
    if (!source) return [];
    const mediaKind = source.type === 'prompt' ? 'text'
      : source.type === 'video-generation' || source.data.mediaKind === 'video' ? 'video'
      : source.data.mediaKind === 'audio' ? 'audio' : 'image';
    return [{ nodeId: source.id, title: String(source.data.title ?? '') || '未命名素材',
      assetId: resolveSourceAssetId(source.id), mediaKind,
      kindLabel: mediaKind === 'text' ? '文本' : mediaKind === 'video' ? '视频' : mediaKind === 'audio' ? '音频' : '图片',
      label: slot.label }];
  }), [controller.nodes, mentionReferences, resolveSourceAssetId]);
  const filtered = useMemo(() => mention ? filterMentionCandidates(options, mention.query) : [], [mention, options]);
  const activeIndex = Math.min(mentionIndex, Math.max(filtered.length - 1, 0));
  const syncMention = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    setMention(findActiveMentionQuery(input.value, input.selectionStart ?? input.value.length));
    setMentionIndex(0);
  }, []);
  const pickMention = useCallback((option: MentionOption) => {
    const input = inputRef.current;
    if (!input) return;
    const caret = input.selectionStart ?? input.value.length;
    const active = findActiveMentionQuery(input.value, caret);
    setMention(null);
    setMentionIndex(0);
    if (!active) return;
    const label = field === 'text' ? option.label : controller.connectReference(nodeId, option.nodeId);
    if (label === null) return;
    const replaced = replaceMentionWithLabel(input.value, active.start, caret, label);
    selectionAfterMention.current = replaced.caret;
    setValue(replaced.text);
  }, [controller, nodeId, field, setValue]);
  const insertReferenceMention = useCallback((label: number) => {
    const input = inputRef.current;
    if (!input) return;
    const caret = input.selectionStart ?? input.value.length;
    const selectionEnd = input.selectionEnd ?? caret;
    const replaced = replaceMentionWithLabel(input.value, caret, selectionEnd, label);
    setMention(null);
    setMentionIndex(0);
    selectionAfterMention.current = replaced.caret;
    setValue(replaced.text);
  }, [setValue]);
  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || !mention) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setMention(null);
    } else if (filtered.length && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'ArrowDown') setMentionIndex((index) => (index + 1) % filtered.length);
      else if (event.key === 'ArrowUp') setMentionIndex((index) => (index - 1 + filtered.length) % filtered.length);
      else pickMention(filtered[activeIndex]);
    }
  }, [mention, filtered, activeIndex, pickMention]);
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  const unknownLabels = field === 'text' && node?.kind === 'prompt'
    ? resolveCanvasMentions(graph, node, String(data.text ?? '')).unknownLabels : [];
  const referenceMode = ['image-to-image', 'image-to-video', 'video-to-video', 'reference-to-video',
    'frames-to-video', 'video-edit', 'video-extend'].includes(String(data.generationMode));
  return <>
    {field === 'prompt' && (mediaReferences.length > 0 || referenceMode) ? (
      <GenerationReferenceStrip
        nodeId={nodeId}
        references={mediaReferences}
        mode={String(data.generationMode ?? '')}
        onInsert={insertReferenceMention}
      />
    ) : null}
    <div className="sc-canvas-prompt-area relative">
      <textarea
        ref={inputRef}
        disabled={field === 'prompt' && data.parameters?.generationStage === 'final-from-draft'}
        className="nodrag nowheel sc-canvas-prompt-text sc-canvas-input w-full resize-none bg-transparent text-[12px] outline-none"
        placeholder={field === 'text' ? '可复用的文本，输入 @ 选择素材' : '提示词，输入 @ 选择素材'}
        {...ime}
        onChange={(event) => {
          ime.onChange(event);
          if (!(event.nativeEvent as InputEvent).isComposing) syncMention();
        }}
        onCompositionStart={() => { ime.onCompositionStart(); setMention(null); }}
        onCompositionEnd={(event) => { ime.onCompositionEnd(event); syncMention(); }}
        onSelect={syncMention}
        onKeyDown={onKeyDown}
        onBlur={() => { ime.onBlur(); setMention(null); }}
        data-testid={field === 'text' ? 'prompt-text' : 'generation-prompt'}
      />
      {mention ? <CanvasMentionMenu inputRef={inputRef}>
        {filtered.length === 0 ? <div className="sc-canvas-mention-empty">
          {options.length > 0 ? '没有匹配的参考素材' : field === 'text'
            ? '先将提示词连接到生成节点，并为生成节点连接参考素材'
            : '还没有已连线的素材，先从素材节点拉线到本节点'}
        </div> : filtered.map((option, index) => <button
          key={option.nodeId}
          type="button"
          className={`sc-canvas-mention-option ${index === activeIndex ? 'sc-canvas-mention-option-active' : ''}`}
          data-testid={`mention-option-${option.nodeId}`}
          onMouseDown={(event) => { event.preventDefault(); pickMention(option); }}
          onMouseEnter={() => setMentionIndex(index)}
        >
          {option.assetId && (option.mediaKind === 'image' || option.mediaKind === 'video')
            ? <img src={canvasAssetThumbnailUrl(option.assetId)} alt="" decoding="async" className="sc-canvas-mention-thumb" />
            : <span className="sc-canvas-mention-thumb sc-canvas-mention-thumb-text">{option.kindLabel}</span>}
          <span className="min-w-0 flex-1 truncate">{option.title}</span>
          <span className="sc-canvas-mention">@参考{option.label}</span>
        </button>)}
      </CanvasMentionMenu> : null}
    </div>
    {field === 'prompt' ? <AttachedPromptCapsules nodeId={nodeId} references={attachedPromptReferences} /> : null}
    {unknownLabels.length > 0 ? <div className="mt-2 text-[11px] text-[var(--color-fail)]" data-testid="mention-unknown">
      提示词中的参考已移除或不存在：@参考{unknownLabels.join('、@参考')}
    </div> : null}
  </>;
}

type VisualMediaKind = 'image' | 'video' | 'audio';

function visualMediaKindOf(source: CanvasFlowNode | undefined, slot: CanvasReferenceSlot): VisualMediaKind {
  if (source?.type === 'video-generation') return 'video';
  if (source?.data.mediaKind === 'video' || source?.data.mediaKind === 'audio') return source.data.mediaKind;
  return slot.sourceKind === 'text' ? 'image' : 'image';
}

function AudioWaveIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" aria-hidden="true">
      <path d="M3 12h2M7 8v8M11 5v14M15 8v8M19 10v4M22 12h-1" />
    </svg>
  );
}

function GenerationReferenceStrip({
  nodeId,
  references,
  mode,
  onInsert,
}: {
  nodeId: string;
  references: CanvasReferenceSlot[];
  mode: string;
  onInsert: (label: number) => void;
}) {
  const controller = useController();
  const [draggingRefId, setDraggingRefId] = useState<string | null>(null);
  const pointerDragRef = useRef<{
    refId: string;
    pointerId: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  const suppressInsertRef = useRef(false);
  const cards = references.map((slot, index) => {
    const source = controller.nodes.find((node) => node.id === slot.sourceNodeId);
    const kind = visualMediaKindOf(source, slot);
    const imageOrdinal = kind === 'image'
      ? references.slice(0, index).filter((candidate) => {
        const predecessor = controller.nodes.find((node) => node.id === candidate.sourceNodeId);
        return visualMediaKindOf(predecessor, candidate) === 'image';
      }).length
      : -1;
    const assetId = source
      ? source.type === 'material' ? (source.data.assetId as string | null) : controller.runtime.get(source.id)?.currentAssetId ?? null
      : null;
    const frameRole = mode === 'image-to-video' && kind === 'image'
      ? imageOrdinal === 0 ? 'first' : imageOrdinal === 1 ? 'last' : null
      : null;
    return {
      slot,
      source,
      kind,
      assetId,
      frameRole,
      title: String(source?.data.title ?? '') || '未命名素材',
    };
  });
  return (
    <div className="sc-canvas-reference-strip" data-testid="reference-strip">
      {cards.map(({ slot, kind, assetId, frameRole, title }, index) => (
        <div
          key={slot.refId}
          className={`sc-canvas-reference-card nodrag nowheel ${draggingRefId === slot.refId ? 'sc-canvas-reference-card-dragging' : ''}`}
          data-reference={slot.label}
          data-reference-index={index}
          data-reference-kind={kind}
          data-source-node={slot.sourceNodeId}
          {...(frameRole ? { 'data-frame-role': frameRole } : {})}
          title={`@参考${slot.label} · ${title}`}
          onPointerDown={(event) => {
            if (event.button !== 0 || (event.target as Element).closest('.sc-canvas-reference-remove')) return;
            pointerDragRef.current = {
              refId: slot.refId,
              pointerId: event.pointerId,
              startX: event.clientX,
              startY: event.clientY,
              moved: false,
            };
          }}
          onPointerMove={(event) => {
            const drag = pointerDragRef.current;
            if (!drag || drag.pointerId !== event.pointerId || drag.moved) return;
            if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
            drag.moved = true;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            setDraggingRefId(drag.refId);
          }}
          onPointerUp={(event) => {
            const drag = pointerDragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            pointerDragRef.current = null;
            setDraggingRefId(null);
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId);
            }
            if (!drag.moved) return;
            suppressInsertRef.current = true;
            window.setTimeout(() => { suppressInsertRef.current = false; }, 0);
            const target = document.elementFromPoint(event.clientX, event.clientY)
              ?.closest<HTMLElement>('[data-reference-index]');
            const targetIndex = Number(target?.dataset.referenceIndex);
            if (Number.isInteger(targetIndex)) controller.reorderReference(nodeId, drag.refId, targetIndex);
          }}
          onPointerCancel={(event) => {
            if (pointerDragRef.current?.pointerId !== event.pointerId) return;
            pointerDragRef.current = null;
            setDraggingRefId(null);
          }}
        >
          <button
            type="button"
            className="sc-canvas-reference-hit"
            aria-label={`在光标处插入 @参考${slot.label}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (suppressInsertRef.current) return;
              onInsert(slot.label);
            }}
          >
            {kind === 'audio' ? (
              <span className="sc-canvas-reference-audio">
                <AudioWaveIcon />
                <span className="truncate">{title}</span>
              </span>
            ) : assetId && (kind === 'image' || kind === 'video') ? (
              <img src={canvasAssetThumbnailUrl(assetId)} alt="" loading="lazy" decoding="async" />
            ) : (
              <span className="sc-canvas-reference-placeholder">{kind === 'video' ? '视频' : '图片'}</span>
            )}
            {kind === 'video' ? <span className="sc-canvas-reference-play" aria-hidden="true">▶</span> : null}
            <span className="sc-canvas-reference-badge tnum" data-testid={`reference-badge-${slot.label}`}>{slot.label}</span>
            {frameRole ? (
              <span className="sc-canvas-reference-frame">
                {frameRole === 'first' ? '首帧' : '尾帧'}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            className="sc-canvas-reference-remove nodrag"
            aria-label={`移除 @参考${slot.label}`}
            data-testid={`detach-ref-${slot.label}`}
            onClick={() => controller.disconnectReference(nodeId, slot.refId)}
          >
            ×
          </button>
        </div>
      ))}
      <div className="sc-canvas-reference-add" data-testid="reference-add-slot"
        aria-label="从素材节点拖线到本节点以添加参考">
        +
      </div>
    </div>
  );
}

function AttachedPromptCapsules({
  nodeId,
  references,
}: {
  nodeId: string;
  references: CanvasReferenceSlot[];
}) {
  const controller = useController();
  if (references.length === 0) return null;
  return (
    <div className="sc-canvas-attached-prompts" data-testid="attached-prompts">
      {references.map((slot) => {
        const source = controller.nodes.find((node) => node.id === slot.sourceNodeId);
        const title = String(source?.data.title ?? '') || '提示词';
        const text = String(source?.data.text ?? '');
        return (
          <span
            key={slot.refId}
            className="sc-canvas-attached-prompt nodrag"
            data-testid={`attached-prompt-ref-${slot.label}`}
            title={text || title}
          >
            <span aria-hidden="true">T</span>
            <span className="max-w-[180px] truncate">{title}</span>
            <button
              type="button"
              className="sc-canvas-attached-prompt-remove"
              aria-label={`解除提示词 @参考${slot.label}`}
              onClick={() => controller.disconnectReference(nodeId, slot.refId)}
            >
              ×
            </button>
          </span>
        );
      })}
    </div>
  );
}

export const GenerationNode = memo(function GenerationNode({
  id,
  type,
  data,
  selected,
  positionAbsoluteX,
  positionAbsoluteY,
}: NodeProps<CanvasFlowNode>) {
  const context = useContext(CanvasNodeContext);
  if (!context) throw new Error('画布节点必须在 CanvasNodeContext 内使用');
  const { controller, capabilities, graph, resolveSourceAssetId } = context;
  const connectIntent = useConnectionIntent(id);
  // 媒体类型由节点种类决定，不能由当前模式推断（否则切模式会换掉整个能力列表）
  const mediaKind = type === 'video-generation' ? 'video' : 'image';
  const available = capabilities.filter((capability) => capability.mediaKind === mediaKind);
  const capability = available.find((candidate) => candidate.key === data.modelKey) ?? null;
  const [modelChangeNote, setModelChangeNote] = useState('');

  const mentionIssues = useMemo(() => {
    const node = graph.nodes.find((candidate) => candidate.id === id);
    if (!node || (node.kind !== 'image-generation' && node.kind !== 'video-generation')) {
      return { unknownLabels: [] as number[] };
    }
    const resolution = resolveCanvasMentions(graph, node, String(data.prompt ?? ''));
    return { unknownLabels: resolution.unknownLabels };
  }, [graph, id, data.prompt]);

  const [variantCount, setVariantCount] = useState<1 | 2 | 4>(1);
  const onRun = useCallback(() => { void controller.runNode(id, { variantCount }); }, [controller, id, variantCount]);
  const onBranch = useCallback(() => { void controller.previewBranch(id, true); }, [controller, id]);
  const runtime = useNodeRuntime(controller.runtime, id);
  // 并发多变体（v2）：有活跃任务时可追加变体（上限护栏在服务端）
  const activePhase = runtime?.activeTaskId ? (runtime.activeTaskPhase ?? 'queued') : null;
  const activeCount = runtime?.activeTasks.length ?? 0;
  const runLabel = activePhase
    ? (activeCount > 1 ? `追加变体（${activeCount} 个进行中）` : '追加变体')
    : (runtime?.currentAssetId ? '重新生成' : '生成');
  const modeOptions = capability?.modes.filter((mode) => !capability.legacyModes?.includes(mode) || mode === data.generationMode) ?? (mediaKind === 'video'
    ? ['text-to-video', 'image-to-video']
    : ['text-to-image', 'image-to-image']);
  const currentMode = (data.generationMode ?? modeOptions[0]) as CanvasGenerationMode;
  const kling4Portrait = capability?.key.split(':provider:')[0] === QINIU_KLING_4_PROVIDER_ID
    && kling4CanvasAspectRatio(currentMode, data.parameters ?? {}) === '3:4';
  const modeHint = capability?.modeHints?.[currentMode] ?? REFERENCE_MODE_HINTS[currentMode];

  return (
    <div
      className={[
        'sc-canvas-node w-full',
        selected ? 'sc-canvas-node-selected' : '',
        activePhase ? 'sc-canvas-node-running' : '',
        ...connectionIntentClasses(connectIntent),
      ].filter(Boolean).join(' ')}
      data-node-kind={mediaKind === 'video' ? 'video-generation' : 'image-generation'}
      data-node-position={`${Math.round(positionAbsoluteX)},${Math.round(positionAbsoluteY)}`}
      data-connect-status={connectIntent?.status}
      {...(runtime?.currentAssetId ? { 'data-canvas-result': runtime.currentAssetId } : {})}
    >
      <ConnectionIntentBadge intent={connectIntent} />
      <NodeSizeControls kind={mediaKind === 'video' ? 'video-generation' : 'image-generation'} selected={selected} />
      <ConnectPort nodeId={id} type="target" position={Position.Left} />
      <div className="sc-canvas-node-body nowheel">
        <div className="flex items-center gap-2">
          <DragHandle />
          <KindIcon iconKey={mediaKind === 'video' ? 'video' : 'image'} />
          <NodeTitle nodeId={id} value={String(data.title ?? '')} placeholder="节点名称" />
        </div>

        <label className="mt-2 block text-[11px] text-ink-secondary">模型</label>
        <select
          className="nodrag sc-canvas-select w-full"
          value={data.modelKey ?? ''}
          data-testid="model-select"
          onChange={(event) => {
            const next = available.find((candidate) => candidate.key === event.target.value);
            const parameters: Record<string, string | number | boolean> = {};
            const changes: string[] = [];
            for (const parameter of next?.parameters ?? []) {
              const old = data.parameters?.[parameter.key];
              if (old === undefined) continue;
              const value = normalizeCanvasParameterValue(parameter, old);
              const invalid = (parameter.options && !parameter.options.includes(String(value)))
                || (parameter.type === 'integer' && !Number.isInteger(value))
                || (typeof value === 'number' && !parameter.specialValues?.includes(value) && ((parameter.min !== undefined && value < parameter.min) || (parameter.max !== undefined && value > parameter.max)));
              if (invalid) {
                if (parameter.default !== undefined) parameters[parameter.key] = parameter.default;
                const label = parameter.default === 'gateway-default' ? '网关默认（待验证）' : String(parameter.default ?? '默认');
                changes.push(`${parameter.label}调整为 ${label}`);
              }
              else parameters[parameter.key] = value;
            }
            if (!data.modelKey && next?.parameters.some((parameter) => parameter.key === 'withAudio')) parameters.withAudio = true;
            if (data.parameters?.generationStage === 'draft' && next && !next.parameters.some((parameter) => parameter.key === 'generationStage')) {
              const resolution = next.parameters.find((parameter) => parameter.key === 'resolution');
              const previous = String(data.parameters.directResolution ?? '');
              if (resolution) parameters.resolution = resolution.options?.includes(previous) ? previous : resolution.default ?? '1080p';
              changes.push('当前模型不支持样片，已切换为直接生成');
            }
            let generationMode = data.generationMode;
            if (next && !next.modes.includes(currentMode) && data.parameters?.generationStage !== 'final-from-draft') {
              generationMode = next.modes.find((mode) => !next.legacyModes?.includes(mode));
              if (generationMode) changes.push(`模式调整为 ${next.modeLabels?.[generationMode] ?? MODE_LABELS[generationMode] ?? generationMode}，请检查参考素材`);
            }
            // A bound final retains its source so a channel switch cannot silently become an ordinary generation.
            if (data.parameters?.generationStage === 'final-from-draft') {
              parameters.generationStage = 'final-from-draft'; parameters.draftAssetId = String(data.parameters.draftAssetId ?? '');
              changes.push('固定样片只可在原模型和渠道转正式');
            }
            setModelChangeNote(changes.join('；'));
            controller.updateNodeData(id, { modelKey: event.target.value || null, parameters, generationMode });
          }}
        >
          <option value="">未选择</option>
          {data.modelKey && !available.some((candidate) => candidate.key === data.modelKey) ? (
            <option value={data.modelKey}>原模型配置已更新，请重新选择模型</option>
          ) : null}
          {canvasModelOptions(available, data.modelKey).map((candidate) => (
            <option key={candidate.key} value={candidate.key}>
              {candidate.displayName}
              {candidate.evidence === 'verified' ? ' · 已验证' : candidate.evidence === 'mapped' ? ' · 已映射' : ''}
            </option>
          ))}
        </select>

        {modelChangeNote ? <div role="status" className="mt-1 text-[11px] text-ink-secondary">{modelChangeNote}</div> : null}
        {capability ? (
          <div className="mt-1 text-[10px] text-ink-tertiary" data-testid="capability-evidence">
            {capability.evidence === 'verified'
              ? '能力状态：已通过真实链路验证'
              : capability.evidence === 'mapped'
                ? '能力状态：请求映射已验证，画布真实样例待补'
                : '能力状态：仅平台资料，公司转发未核对'}
          </div>
        ) : null}

        {capability?.parameters.some((parameter) => parameter.key === 'generationStage') ? <>
          <label className="mt-2 block text-[11px] text-ink-secondary">生成阶段</label>
          <select className="nodrag sc-canvas-select w-full" aria-label="生成阶段" value={String(data.parameters?.generationStage ?? 'direct')}
            onChange={(event) => {
              const previous = data.parameters?.generationStage ?? 'direct';
              const next = event.target.value;
              const parameters: Record<string, string | number | boolean> = { ...(data.parameters ?? {}), generationStage: next };
              if (previous === 'direct') parameters.directResolution = String(data.parameters?.resolution ?? '1080p');
              parameters.resolution = next === 'draft' ? '480p' : String(data.parameters?.directResolution ?? '1080p');
              delete parameters.draftAssetId;
              controller.updateNodeData(id, { parameters });
            }}>
            <option value="direct">直接生成正式视频</option><option value="draft">先生成样片 · 480p</option>
            {data.parameters?.generationStage === 'final-from-draft' ? <option value="final-from-draft">基于选中样片转正式 · 1080p</option> : null}
          </select>
        </> : null}
        <label className="mt-2 block text-[11px] text-ink-secondary">模式</label>
        <select
          className="nodrag sc-canvas-select w-full"
          value={currentMode}
          data-testid="mode-select"
          disabled={data.parameters?.generationStage === 'final-from-draft'}
          onChange={(event) => {
            const nextMode = event.target.value as CanvasGenerationMode;
            // 切模式时清掉新模式不接受的参数键（界面同步隐藏，残留值也不进计划）
            const remainingParameters = Object.fromEntries(
              Object.entries(data.parameters ?? {}).filter(([key]) => {
                const declared = capability?.parameters.find((parameter) => parameter.key === key);
                return !declared?.modes || declared.modes.includes(nextMode);
              }),
            );
            controller.updateNodeData(id, {
              generationMode: nextMode,
              parameters: remainingParameters,
            });
          }}
        >
          {(modeOptions as string[]).map((mode) => (
            <option key={mode} value={mode}>
              {capability?.modeLabels?.[mode as CanvasGenerationMode] ?? MODE_LABELS[mode] ?? mode}
            </option>
          ))}
        </select>

        {capability?.legacyModes?.includes(currentMode) ? (
          <button type="button" className="nodrag sc-canvas-button mt-1" onClick={(event) => {
            event.currentTarget.blur();
            controller.updateNodeData(id, { generationMode: 'reference-to-video' });
          }}>转换为全能参考（保留素材与提示词）</button>
        ) : null}

        {modeHint ? (
          <div className="mt-1 text-[10px] text-ink-tertiary" data-testid="mode-hint">
            {modeHint}
          </div>
        ) : null}

        {capability && capability.parameters.length > 0 ? (
          <div className="mt-2 space-y-1">
            {capability.parameters
              .filter((parameter) => !['generationStage', 'draftAssetId', 'directResolution'].includes(parameter.key))
              .filter((parameter) => data.parameters?.generationStage !== 'final-from-draft' || ['resolution', ...(capability.providerKind === 'company' ? [] : ['outputFormat', 'watermark'])].includes(parameter.key))
              .filter((parameter) => !parameter.modes || parameter.modes.includes(currentMode))
              .map((parameter) => {
                const fixedPortraitResolution = kling4Portrait && parameter.key === 'resolution';
                const options = fixedPortraitResolution ? [QINIU_KLING_4_PORTRAIT.resolution] : canvasParameterOptions(
                  capability?.key,
                  parameter.key,
                  parameter.options,
                  data.parameters ?? {},
                  capability,
                );
                const rawValue = String(
                  parameter.key === 'resolution' && data.parameters?.generationStage === 'draft'
                    ? '480p'
                    : data.parameters?.[parameter.key] ?? parameter.default ?? '',
                );
                const selectedValue = options.includes(rawValue) ? rawValue : options[0] ?? rawValue;
                return <div key={parameter.key} className="flex items-center gap-2">
                <span className="text-[11px] text-ink-secondary">{parameter.label}</span>
                {parameter.type === 'enum' ? (
                  <select
                    className="nodrag sc-canvas-select flex-1"
                    disabled={fixedPortraitResolution || (parameter.key === 'resolution' && ['draft', 'final-from-draft'].includes(String(data.parameters?.generationStage)))}
                    value={selectedValue}
                    aria-label={parameter.label}
                    onChange={(event) => controller.updateNodeData(id, {
                      parameters: parameter.key === 'aspectRatio' || parameter.key === 'resolution'
                        ? updateCanvasParameter(
                          capability?.key,
                          data.parameters ?? {},
                          parameter.key,
                          event.target.value,
                          capability,
                        )
                        : { ...(data.parameters ?? {}), [parameter.key]: event.target.value },
                    })}
                  >
                    {options.map((option) => (
                      <option key={option} value={option}>{option === 'gateway-default' ? '网关默认（待验证）' : option === 'adaptive' ? '自动' : option === '4k' ? '4K' : option}</option>
                    ))}
                  </select>
                ) : (parameter.specialValues?.includes(-1) || (parameter.key === 'durationSec' && parameter.type === 'integer' && parameter.min !== undefined && parameter.max !== undefined)) ? (
                  <select className="nodrag sc-canvas-select flex-1" aria-label={parameter.label}
                    value={Number(data.parameters?.[parameter.key] ?? parameter.default ?? 5)}
                    onChange={(event) => controller.updateNodeData(id, {
                      parameters: { ...(data.parameters ?? {}), [parameter.key]: Number(event.target.value) },
                    })}>
                    {parameter.specialValues?.includes(-1) ? <option value={-1}>自动</option> : null}
                    {Array.from({ length: (parameter.max ?? 15) - (parameter.min ?? 4) + 1 }, (_, index) => (parameter.min ?? 4) + index)
                      .map((seconds) => <option key={seconds} value={seconds}>{seconds} 秒</option>)}
                  </select>
                ) : parameter.type === 'boolean' ? (
                  <input
                    type="checkbox"
                    aria-label={parameter.label}
                    checked={Boolean(data.parameters?.[parameter.key] ?? parameter.default ?? false)}
                    onChange={(event) => controller.updateNodeData(id, {
                      parameters: { ...(data.parameters ?? {}), [parameter.key]: event.target.checked },
                    })}
                  />
                ) : (
                  <input
                    className="nodrag sc-canvas-input flex-1 bg-transparent text-[11px] outline-none"
                    type="number"
                    aria-label={parameter.label}
                    min={parameter.min}
                    max={parameter.max}
                    step={parameter.type === 'integer' ? 1 : 'any'}
                    value={Number(data.parameters?.[parameter.key] ?? parameter.default ?? 0)}
                    /* 输入中只夹上限（不打断多位数录入），失焦再夹下限、取整并兜底默认值 */
                    onChange={(event) => {
                      const raw = Number(event.target.value);
                      if (!Number.isFinite(raw)) return;
                      const value = parameter.max !== undefined ? Math.min(parameter.max, raw) : raw;
                      controller.updateNodeData(id, {
                        parameters: { ...(data.parameters ?? {}), [parameter.key]: value },
                      }, { coalesce: `param:${id}:${parameter.key}` });
                    }}
                    onBlur={(event) => {
                      const fallback = Number(parameter.default ?? parameter.min ?? 0);
                      const raw = event.target.value.trim() === '' ? fallback : Number(event.target.value);
                      let value = Number.isFinite(raw) ? raw : fallback;
                      if (parameter.min !== undefined) value = Math.max(parameter.min, value);
                      if (parameter.max !== undefined) value = Math.min(parameter.max, value);
                      if (parameter.type === 'integer') value = Math.round(value);
                      if (value !== Number(data.parameters?.[parameter.key] ?? parameter.default ?? 0)) {
                        controller.updateNodeData(id, {
                          parameters: { ...(data.parameters ?? {}), [parameter.key]: value },
                        });
                      }
                    }}
                  />
                )}
              </div>;
              })}
          </div>
        ) : null}

        <CanvasPromptInput nodeId={id} data={data} field="prompt" />

        {mentionIssues.unknownLabels.length > 0 ? (
          <div className="mt-2 text-[11px] text-[var(--color-fail)]" data-testid="mention-unknown">
            提示词中的参考已移除或不存在：@参考{mentionIssues.unknownLabels.join('、@参考')}
          </div>
        ) : null}

        <div className="mt-3 flex items-center gap-2">
          <div className="nodrag flex items-center rounded-full border border-[var(--color-hairline)]" data-testid="variant-count">
            {([1, 2, 4] as const).map((count) => (
              <button
                key={count}
                type="button"
                className={`sc-canvas-variant-option ${variantCount === count ? 'sc-canvas-variant-option-active' : ''}`}
                aria-label={`生成 ${count} 个变体`}
                aria-pressed={variantCount === count}
                onClick={() => setVariantCount(count)}
              >
                ×{count}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="nodrag sc-canvas-button sc-canvas-button-primary flex-1"
            data-testid="run-node"
            title={activePhase
              ? `已有 ${activeCount} 个任务进行中（${STATUS_TEXT[activePhase] ?? activePhase}），新变体将并行排队。`
              : undefined}
            onClick={onRun}
          >
            {runLabel}
          </button>
          <button type="button" className="nodrag sc-canvas-button" data-testid="run-branch" onClick={onBranch}>
            运行分支
          </button>
        </div>

        <NodeStatus nodeId={id} />
      </div>
      <ConnectPort nodeId={id} type="source" position={Position.Right} />
    </div>
  );
});
