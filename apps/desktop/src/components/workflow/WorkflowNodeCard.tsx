import React from 'react';
import type { NodeProps } from '@xyflow/react';
import type { WorkflowNodeData, WorkflowNodeType } from '@api-lab/api-types';
import type { WorkflowNodeLiveState } from '../../store/useWorkflowRunStore';
import { StartNodeCard } from './nodes/StartNodeCard';
import { RequestNodeCard } from './nodes/RequestNodeCard';
import { EvaluateNodeCard } from './nodes/EvaluateNodeCard';
import { DisplayNodeCard } from './nodes/DisplayNodeCard';
import { UtilityNodeCard } from './nodes/UtilityNodeCard';
import { LoopNodeCard } from './nodes/LoopNodeCard';

export interface WorkflowCanvasNodeData extends WorkflowNodeData {
  nodeType: WorkflowNodeType;
  liveState?: WorkflowNodeLiveState;
  isMissingEndpoint?: boolean;
  [key: string]: unknown;
}

const WorkflowNodeCardInner: React.FC<NodeProps> = ({
  id,
  data,
  selected,
  width,
  height,
}) => {
  const nodeData = data as WorkflowCanvasNodeData;
  const nodeType = nodeData.nodeType || 'http_request';
  const isSelected = Boolean(selected);

  switch (nodeType) {
    case 'start':
      return (
        <StartNodeCard
          id={id}
          data={nodeData}
          selected={isSelected}
          width={width}
          height={height}
        />
      );
    case 'http_request':
    case 'grpc_unary':
    case 'grpc_stream':
    case 'fix_session':
    case 'fix_send':
      return (
        <RequestNodeCard
          id={id}
          nodeType={nodeType}
          data={nodeData}
          selected={isSelected}
          width={width}
          height={height}
        />
      );
    case 'evaluate':
      return (
        <EvaluateNodeCard
          id={id}
          data={nodeData}
          selected={isSelected}
          width={width}
          height={height}
        />
      );
    case 'display':
      return (
        <DisplayNodeCard
          id={id}
          data={nodeData}
          selected={isSelected}
          width={width}
          height={height}
        />
      );
    case 'loop':
      return (
        <LoopNodeCard id={id} data={nodeData} selected={isSelected} width={width} height={height} />
      );
    case 'assert':
    case 'condition':
    case 'transform':
    case 'file_asset':
    case 'note':
    default:
      return (
        <UtilityNodeCard
          id={id}
          nodeType={
            nodeType === 'assert' ||
            nodeType === 'condition' ||
            nodeType === 'transform' ||
            nodeType === 'file_asset' ||
            nodeType === 'note'
              ? nodeType
              : 'transform'
          }
          data={nodeData}
          selected={isSelected}
          width={width}
          height={height}
        />
      );
  }
};

export const WorkflowNodeCard = React.memo(WorkflowNodeCardInner);
WorkflowNodeCard.displayName = 'WorkflowNodeCard';
