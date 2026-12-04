'use client';

import {
  Position,
  getBezierPath,
  type ConnectionLineComponentProps,
} from '@xyflow/react';
import { useContext } from 'react';
import type { CanvasPoint } from '@/lib/creative-canvas/types';
import { CanvasNodeContext } from './node-context';
import {
  CanvasConnectionIntentStore,
  useCanvasConnectionIntent,
} from './connection-intent-store';

const FALLBACK_CONNECTION_INTENT = new CanvasConnectionIntentStore();

/** 拖拽中的预览线：合法整卡命中时吸附到标准端口，反向拉线吸附来源右缘。 */
export function CanvasConnectionLine({
  fromX,
  fromY,
  toX,
  toY,
  fromPosition,
  toPosition,
}: ConnectionLineComponentProps) {
  const context = useContext(CanvasNodeContext);
  const intent = useCanvasConnectionIntent(context?.connectionIntent ?? FALLBACK_CONNECTION_INTENT);
  const snapped = intent?.status === 'valid' ? intent.snapPoint : null;
  const targetPosition = snapped
    ? (intent?.originHandleType === 'target' ? Position.Right : Position.Left)
    : toPosition;
  const [path] = getBezierPath({
    sourceX: fromX,
    sourceY: fromY,
    sourcePosition: fromPosition,
    targetX: snapped?.x ?? toX,
    targetY: snapped?.y ?? toY,
    targetPosition,
  });
  return (
    <path
      d={path}
      className={[
        'react-flow__connection-path',
        'sc-canvas-connection-preview',
        intent?.status === 'valid' ? 'sc-canvas-connection-preview-valid' : '',
        intent?.status === 'invalid' ? 'sc-canvas-connection-preview-invalid' : '',
      ].filter(Boolean).join(' ')}
      data-testid="connection-preview-line"
      data-connection-status={intent?.status ?? 'none'}
    />
  );
}

/** 新建菜单打开期间的暂挂曲线，端点使用 wrapper 内屏幕坐标。 */
export function CanvasPendingConnection({
  source,
  target,
}: {
  source: CanvasPoint;
  target: CanvasPoint;
}) {
  const [path] = getBezierPath({
    sourceX: source.x,
    sourceY: source.y,
    sourcePosition: Position.Right,
    targetX: target.x,
    targetY: target.y,
    targetPosition: Position.Left,
  });
  return (
    <svg className="sc-canvas-pending-connection" aria-hidden="true" data-testid="connection-pending-line">
      <path d={path} className="sc-canvas-pending-connection-path" />
    </svg>
  );
}
