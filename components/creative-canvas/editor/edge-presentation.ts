import type { Edge } from '@xyflow/react';
import { canvasDraftBindingEdges } from '@/lib/creative-canvas/draft-binding-edges';
import { isProvenanceEdge } from '@/lib/creative-canvas/graph';
import type { CanvasGraph } from '@/lib/creative-canvas/types';

/** Display-only protection shared by provenance lineage and the fixed Draft binding. */
function protectedEdge<T extends Edge>(edge: T, className?: string): T {
  return {
    ...edge,
    ...(className ? { className } : {}),
    selectable: false,
    deletable: false,
    focusable: false,
    reconnectable: false,
    data: { ...edge.data, canvasProtected: true },
  };
}

/** Canvas-only decoration. It never mutates or rewrites the persisted graph edges. */
export function canvasDisplayEdges(
  edges: Edge[],
  graph: CanvasGraph,
  hoveredEdgeId: string | null = null,
): Edge[] {
  const ordinary = edges.map((edge) => {
    const connection = {
      source: edge.source,
      target: edge.target,
      ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
    };
    const displayed = isProvenanceEdge(graph, connection)
      ? protectedEdge(edge, [edge.className, 'sc-canvas-edge-protected'].filter(Boolean).join(' '))
      : edge;
    return hoveredEdgeId === edge.id
      ? { ...displayed, data: { ...displayed.data, canvasEdgeHovered: true } }
      : displayed;
  });
  const draftBindings = canvasDraftBindingEdges(graph).map((edge) => protectedEdge({
    ...edge,
    type: 'smoothstep',
    className: 'sc-canvas-draft-binding sc-canvas-edge-protected',
    label: '固定样片',
    markerEnd: { type: 'arrowclosed' } as Edge['markerEnd'],
    style: { stroke: 'var(--color-ink-tertiary)', strokeDasharray: '6 4' },
    labelStyle: { fill: 'var(--color-ink-secondary)', fontSize: 11 },
    labelBgStyle: { fill: 'var(--color-surface)' },
  } as Edge));
  return [...ordinary, ...draftBindings];
}
