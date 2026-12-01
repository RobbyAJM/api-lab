import React from 'react';
import { Handle, Position, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { FolderGit2, Plus } from 'lucide-react';

export type QuickStartActionKind = 'add_blocks' | 'api_example' | 'from_collection';

export interface QuickStartNodeData {
  kind: QuickStartActionKind;
  label: string;
  onTrigger: (kind: QuickStartActionKind) => void;
  [key: string]: unknown;
}

const QuickStartPillNodeInner: React.FC<NodeProps> = ({ data }) => {
  const pill = data as QuickStartNodeData;

  const toneClasses =
    pill.kind === 'add_blocks'
      ? 'border-sky-400/50 text-sky-300 hover:bg-sky-500/10 hover:border-sky-400/80'
      : pill.kind === 'api_example'
      ? 'border-orange-400/50 text-orange-300 hover:bg-orange-500/10 hover:border-orange-400/80'
      : 'border-emerald-400/50 text-emerald-300 hover:bg-emerald-500/10 hover:border-emerald-400/80';

  return (
    <div className="relative workflow-node-enter">
      <Handle
        id="in"
        type="target"
        position={Position.Left}
        className="!opacity-0 !pointer-events-none !w-1 !h-1"
        style={{ top: '50%' }}
      />
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          pill.onTrigger(pill.kind);
        }}
        className={`nodrag w-[206px] h-9 px-3.5 rounded-[7px] bg-zinc-950/90 border flex items-center gap-2.5 text-xs font-medium transition-all duration-150 cursor-pointer ${toneClasses}`}
      >
        {pill.kind === 'add_blocks' ? (
          <Plus size={14} className="flex-shrink-0" />
        ) : pill.kind === 'api_example' ? (
          <span className="px-1 py-0.5 rounded-[3px] border border-orange-400/50 text-[8px] font-mono font-bold leading-none flex-shrink-0">
            HTTP
          </span>
        ) : (
          <FolderGit2 size={14} className="flex-shrink-0" />
        )}
        <span className="truncate">{pill.label}</span>
      </button>
    </div>
  );
};

export const QuickStartPillNode = React.memo(QuickStartPillNodeInner);
QuickStartPillNode.displayName = 'QuickStartPillNode';

/**
 * Builds the 3 non-persisted empty-state quick-start guide nodes & smooth curved edges
 * anchored relative to the Start node position (never persisted into workflow definition).
 */
export function buildEmptyQuickStartProjection(
  startNode: { id: string; position: { x: number; y: number }; width?: number },
  onTrigger: (kind: QuickStartActionKind) => void
): { nodes: Node[]; edges: Edge[] } {
  const baseX = (startNode.position?.x ?? 80) + (startNode.width ?? 256) + 92;
  const centerY = (startNode.position?.y ?? 180) + 34;

  const items: Array<{
    id: string;
    kind: QuickStartActionKind;
    label: string;
    offsetY: number;
    stroke: string;
  }> = [
    {
      id: '__qs_add_blocks',
      kind: 'add_blocks',
      label: 'Add nodes',
      offsetY: -54,
      stroke: 'oklch(68% 0.18 250 / 0.65)',
    },
    {
      id: '__qs_api_example',
      kind: 'api_example',
      label: 'API example',
      offsetY: 0,
      stroke: 'rgb(var(--color-secondary) / 0.65)',
    },
    {
      id: '__qs_from_collection',
      kind: 'from_collection',
      label: 'Create from collection',
      offsetY: 54,
      stroke: 'oklch(72% 0.17 155 / 0.65)',
    },
  ];

  const nodes: Node[] = items.map((item) => ({
    id: item.id,
    type: 'quickStartAction',
    position: { x: baseX, y: Math.round(centerY + item.offsetY) },
    draggable: false,
    selectable: false,
    connectable: false,
    focusable: false,
    data: {
      kind: item.kind,
      label: item.label,
      onTrigger,
    },
  }));

  const edges: Edge[] = items.map((item) => ({
    id: `__qs_edge_${item.kind}`,
    source: startNode.id,
    sourceHandle: 'next',
    target: item.id,
    targetHandle: 'in',
    type: 'default',
    selectable: false,
    focusable: false,
    interactionWidth: 0,
    style: {
      stroke: item.stroke,
      strokeWidth: 1.75,
    },
  }));

  return { nodes, edges };
}
