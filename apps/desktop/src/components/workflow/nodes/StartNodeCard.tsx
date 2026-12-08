import React from 'react';
import { Handle, Position } from '@xyflow/react';
import type { WorkflowTriggerType } from '@api-lab/api-types';
import { ArrowRightToLine, ChevronDown, Plus, Trash2 } from 'lucide-react';
import { createWorkflowId } from '../../../utils/workflowSchema';
import { useWorkflowCanvasActions } from '../WorkflowCanvasContext';
import type { WorkflowCanvasNodeData } from '../WorkflowNodeCard';
import { WorkflowNodeFrame } from '../WorkflowNodeFrame';
import { VariableInput } from '../../common/VariableInput';

interface StartNodeCardProps {
  id: string;
  data: WorkflowCanvasNodeData;
  selected: boolean;
  width?: number;
  height?: number;
}

export const StartNodeCard: React.FC<StartNodeCardProps> = ({
  id,
  data,
  selected,
  width,
  height,
}) => {
  const { onUpdateNodeData, onChangeRunMode } = useWorkflowCanvasActions();
  const variables = data.variables || [];
  const triggerType: WorkflowTriggerType = data.trigger_type || 'manual';

  const handleTriggerChange = (next: WorkflowTriggerType) => {
    onUpdateNodeData(id, { trigger_type: next });
    if (next === 'live') {
      onChangeRunMode('live');
    } else if (next === 'test' || next === 'manual') {
      onChangeRunMode('test');
    }
  };

  const handleAddInput = () => {
    onUpdateNodeData(id, {
      variables: [
        ...variables,
        { id: createWorkflowId('var'), key: '', value: '', enabled: true },
      ],
    });
  };

  return (
    <WorkflowNodeFrame
      nodeId={id}
      nodeType="start"
      selected={selected}
      width={width}
      height={height}
      liveState={data.liveState}
    >
      {/* Signature left orange accent strip (inner element, zero border-l-4) */}
      <span
        aria-hidden="true"
        className="absolute left-0 top-0 bottom-0 w-[4px] rounded-l-[5px] bg-secondary pointer-events-none"
      />

      {/* Output handle aligned cleanly on the right edge */}
      <Handle
        id="next"
        type="source"
        position={Position.Right}
        className="workflow-port-handle"
        style={{ top: '50%' }}
        title="Start flow output"
      />

      {/* Header Row */}
      <div className="pl-3.5 pr-2.5 h-9 border-b border-zinc-800/80 flex items-center justify-between gap-2 flex-shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <ArrowRightToLine size={13} className="text-zinc-300 flex-shrink-0" />
          <span className="text-xs font-semibold text-zinc-100 truncate">
            {data.label || 'Start'}
          </span>
        </div>

        <div className="relative flex items-center nodrag flex-shrink-0">
          <select
            aria-label="Change trigger"
            value={triggerType}
            onChange={(e) => handleTriggerChange(e.target.value as WorkflowTriggerType)}
            className="appearance-none bg-transparent hover:bg-zinc-850 rounded pl-1.5 pr-4 py-0.5 text-[11px] text-zinc-400 hover:text-zinc-200 focus:outline-none cursor-pointer transition-colors"
          >
            <option value="manual" className="bg-zinc-900 text-zinc-200">
              Change trigger
            </option>
            <option value="test" className="bg-zinc-900 text-zinc-200">
              Test Run
            </option>
            <option value="live" className="bg-zinc-900 text-zinc-200">
              Live Listener
            </option>
          </select>
          <ChevronDown
            size={11}
            className="pointer-events-none absolute right-1 text-zinc-500"
          />
        </div>
      </div>

      {/* Inputs Body */}
      <div className="pl-3.5 pr-3 py-2 flex-1 flex flex-col gap-1.5 min-h-0 overflow-y-auto nodrag nowheel">
        {variables.length > 0 && (
          <div className="space-y-1">
            {variables.map((v, idx) => (
              <div key={v.id} className="flex items-center gap-1">
                <input
                  type="text"
                  value={v.key}
                  onChange={(e) =>
                    onUpdateNodeData(id, {
                      variables: variables.map((item, i) =>
                        i === idx ? { ...item, key: e.target.value } : item
                      ),
                    })
                  }
                  placeholder="key"
                  className="w-20 min-w-0 bg-zinc-950 border border-zinc-800 rounded-[4px] px-1.5 py-0.5 text-[11px] font-mono text-primary placeholder-zinc-600 focus:outline-none focus:border-zinc-700"
                />
                <VariableInput
                  compact
                  value={v.value}
                  onChange={(val) =>
                    onUpdateNodeData(id, {
                      variables: variables.map((item, i) =>
                        i === idx ? { ...item, value: val } : item
                      ),
                    })
                  }
                  placeholder="value"
                  ariaLabel={`${v.key || 'Variable'} value`}
                  className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded-[4px] focus-within:border-zinc-700"
                />
                <button
                  type="button"
                  onClick={() =>
                    onUpdateNodeData(id, {
                      variables: variables.filter((_, i) => i !== idx),
                    })
                  }
                  className="p-0.5 text-zinc-500 hover:text-red-400 transition-colors"
                  title="Remove input"
                >
                  <Trash2 size={11} />
                </button>
              </div>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={handleAddInput}
          className="nodrag inline-flex items-center gap-1.5 py-1 text-[11px] text-zinc-400 hover:text-zinc-100 transition-colors self-start"
        >
          <Plus size={12} />
          <span>Add input</span>
        </button>
      </div>
    </WorkflowNodeFrame>
  );
};
