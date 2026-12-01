import React, { useMemo, useRef } from 'react';
import { Handle, Position } from '@xyflow/react';
import { ChevronDown, Code2, Crosshair, GripVertical, Plus, X } from 'lucide-react';
import { tokenizeJsLine } from '../../../utils/jsHighlight';
import { createWorkflowId } from '../../../utils/workflowSchema';
import { useWorkflowCanvasActions } from '../WorkflowCanvasContext';
import type { WorkflowCanvasNodeData } from '../WorkflowNodeCard';
import { WorkflowNodeFrame } from '../WorkflowNodeFrame';

interface EvaluateNodeCardProps {
  id: string;
  data: WorkflowCanvasNodeData;
  selected: boolean;
  width?: number;
  height?: number;
}

export const EvaluateNodeCard: React.FC<EvaluateNodeCardProps> = ({
  id,
  data,
  selected,
  width,
  height,
}) => {
  const { onUpdateNodeData } = useWorkflowCanvasActions();
  const preRef = useRef<HTMLPreElement>(null);

  const language = data.evaluate_language || 'ts';
  const inputs =
    data.evaluate_inputs && data.evaluate_inputs.length > 0
      ? data.evaluate_inputs
      : [{ id: 'default_req', name: 'request', path: '' }];
  const script = data.evaluate_script ?? data.script ?? '';
  const live = data.liveState;

  const highlightedLines = useMemo(() => {
    const rawLines = script.split('\n');
    return rawLines.map((line, lineIdx) => {
      const tokens = tokenizeJsLine(line);
      return (
        <React.Fragment key={lineIdx}>
          {tokens.map((token, tIdx) => {
            let colorClass = 'text-zinc-200';
            if (token.type === 'keyword') colorClass = 'text-pink-400 font-medium';
            else if (token.type === 'global') colorClass = 'text-sky-300';
            else if (token.type === 'string') colorClass = 'text-emerald-300';
            else if (token.type === 'comment') colorClass = 'text-zinc-500 italic';
            else if (token.type === 'number') colorClass = 'text-amber-300';
            else if (token.type === 'boolean') colorClass = 'text-orange-400';
            else if (token.type === 'operator') colorClass = 'text-zinc-400';
            else if (token.type === 'delimiter') colorClass = 'text-zinc-400';
            return (
              <span key={`${lineIdx}-${tIdx}`} className={colorClass}>
                {token.text}
              </span>
            );
          })}
          {lineIdx < rawLines.length - 1 && '\n'}
        </React.Fragment>
      );
    });
  }, [script]);

  const handleScrollSync = (e: React.UIEvent<HTMLTextAreaElement>) => {
    if (preRef.current) {
      preRef.current.scrollTop = e.currentTarget.scrollTop;
      preRef.current.scrollLeft = e.currentTarget.scrollLeft;
    }
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const nextVal = `${script.slice(0, start)}  ${script.slice(end)}`;
      onUpdateNodeData(id, { evaluate_script: nextVal });
      requestAnimationFrame(() => {
        target.setSelectionRange(start + 2, start + 2);
      });
    }
  };

  const handleAddVariable = () => {
    const nextIdx = inputs.length + 1;
    onUpdateNodeData(id, {
      evaluate_inputs: [
        ...inputs,
        { id: createWorkflowId('in'), name: `var${nextIdx}`, path: '' },
      ],
    });
  };

  const passedTests = live?.assertions?.filter((a) => a.passed).length ?? 0;
  const totalTests = live?.assertions?.length ?? 0;

  return (
    <WorkflowNodeFrame
      nodeId={id}
      nodeType="evaluate"
      selected={selected}
      width={width}
      height={height}
      liveState={live}
    >
      {/* Header Row */}
      <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between gap-2 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Code2 size={14} className="text-zinc-300 flex-shrink-0" />
          <span className="text-xs font-semibold text-zinc-100 truncate">
            {data.label || 'Evaluate'}
          </span>
        </div>

        <div className="relative flex items-center nodrag flex-shrink-0">
          <select
            aria-label="Evaluate language"
            value={language}
            onChange={(e) =>
              onUpdateNodeData(id, { evaluate_language: e.target.value as 'js' | 'ts' })
            }
            className="appearance-none bg-zinc-950 border border-zinc-750 hover:border-zinc-600 rounded-[4px] pl-1.5 pr-4 py-0.5 text-[10px] font-mono font-semibold text-zinc-200 focus:outline-none cursor-pointer transition-colors"
          >
            <option value="ts" className="bg-zinc-900 text-zinc-200">
              TS
            </option>
            <option value="js" className="bg-zinc-900 text-zinc-200">
              JS
            </option>
          </select>
          <ChevronDown
            size={10}
            className="pointer-events-none absolute right-1 text-zinc-400"
          />
        </div>
      </div>

      {/* Input Binding Rows */}
      <div className="px-3 py-2 border-b border-zinc-800/70 space-y-1.5 flex-shrink-0">
        {inputs.map((inp, idx) => (
          <div key={inp.id} className="relative flex items-center gap-1.5 min-h-[24px]">
            {idx === 0 && (
              <Handle
                id="in"
                type="target"
                position={Position.Left}
                className="workflow-port-handle"
                style={{ left: -16, top: '50%' }}
                title="Input payload"
              />
            )}
            <GripVertical size={11} className="text-zinc-600 flex-shrink-0" />
            <input
              type="text"
              value={inp.name}
              onChange={(e) =>
                onUpdateNodeData(id, {
                  evaluate_inputs: inputs.map((item, i) =>
                    i === idx ? { ...item, name: e.target.value } : item
                  ),
                })
              }
              aria-label="Input variable name"
              className="nodrag w-20 min-w-0 bg-transparent text-[11px] font-mono font-medium text-zinc-200 focus:outline-none focus:bg-zinc-950 focus:px-1 rounded-[3px]"
            />
            <div className="nodrag flex-1 min-w-0 flex items-center gap-1 px-1.5 h-6 rounded-[4px] bg-zinc-950 border border-zinc-800 focus-within:border-zinc-600 transition-colors">
              <Crosshair size={10} className="text-zinc-500 flex-shrink-0" />
              <input
                type="text"
                value={inp.path || ''}
                onChange={(e) =>
                  onUpdateNodeData(id, {
                    evaluate_inputs: inputs.map((item, i) =>
                      i === idx ? { ...item, path: e.target.value } : item
                    ),
                  })
                }
                placeholder="Enter path..."
                className="w-full min-w-0 bg-transparent text-[10px] font-mono text-zinc-200 placeholder-zinc-600 focus:outline-none"
              />
            </div>
            {idx > 0 && (
              <button
                type="button"
                onClick={() =>
                  onUpdateNodeData(id, {
                    evaluate_inputs: inputs.filter((_, i) => i !== idx),
                  })
                }
                className="nodrag p-0.5 text-zinc-500 hover:text-red-400 transition-colors"
                title="Remove binding"
              >
                <X size={11} />
              </button>
            )}
          </div>
        ))}

        {/* Add variable row */}
        <button
          type="button"
          onClick={handleAddVariable}
          className="nodrag w-full flex items-center justify-between pl-4 pr-1 py-0.5 text-[11px] text-zinc-500 hover:text-zinc-200 transition-colors"
        >
          <span className="font-mono">variable</span>
          <Plus size={12} />
        </button>
      </div>

      {/* Inline Syntax-Highlighted Script Editor (expands seamlessly on manual resize) */}
      <div className="nodrag nowheel relative flex-1 min-h-[88px] bg-zinc-950/85 overflow-hidden">
        <pre
          ref={preRef}
          aria-hidden="true"
          className="absolute inset-0 m-0 px-3 py-2.5 font-mono text-[11px] leading-[1.45] whitespace-pre overflow-hidden pointer-events-none select-none text-zinc-200"
        >
          {highlightedLines}
          {'\n'}
        </pre>
        <textarea
          value={script}
          onChange={(e) => onUpdateNodeData(id, { evaluate_script: e.target.value })}
          onKeyDown={handleEditorKeyDown}
          onScroll={handleScrollSync}
          spellCheck={false}
          aria-label="Evaluate script"
          placeholder={'pm.test("Status code is 200", () => {\n  pm.expect(request.http.status).to.equal(200);\n});'}
          className="absolute inset-0 w-full h-full m-0 px-3 py-2.5 font-mono text-[11px] leading-[1.45] bg-transparent text-transparent caret-zinc-100 placeholder-zinc-600 resize-none focus:outline-none whitespace-pre overflow-auto"
        />
      </div>

      {/* Right-Aligned Output Port Rows (Result / Tests / Evals) */}
      <div className="py-1.5 border-t border-zinc-800/80 space-y-0.5 flex-shrink-0 pr-3 pl-3">
        <div className="relative h-5 flex items-center justify-end gap-1.5 text-[11px]">
          <span className="text-zinc-300 font-medium">Result</span>
          <span className="text-[10px] font-mono text-zinc-500 w-3 text-center">?</span>
          <Handle
            id="result"
            type="source"
            position={Position.Right}
            className="workflow-port-handle"
            style={{ right: -16, top: '50%' }}
            title="Output: Result (returned value)"
          />
        </div>

        <div className="relative h-5 flex items-center justify-end gap-1.5 text-[11px]">
          {totalTests > 0 && (
            <span
              className={`text-[10px] font-mono tabular-nums mr-1 ${
                passedTests === totalTests ? 'text-emerald-400' : 'text-red-400'
              }`}
            >
              {passedTests}/{totalTests}
            </span>
          )}
          <span className="text-zinc-300 font-medium">Tests</span>
          <span className="text-[10px] font-mono text-zinc-500 w-3 text-center">[]</span>
          <span
            className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
              totalTests > 0
                ? passedTests === totalTests
                  ? 'bg-emerald-400'
                  : 'bg-red-400'
                : 'bg-secondary/85'
            }`}
          />
          <Handle
            id="tests"
            type="source"
            position={Position.Right}
            className="workflow-port-handle workflow-port-handle-success"
            style={{ right: -16, top: '50%' }}
            title="Output: Tests (pm.test results)"
          />
        </div>

        <div className="relative h-5 flex items-center justify-end gap-1.5 text-[11px]">
          <span className="text-zinc-300 font-medium">Evals</span>
          <span className="text-[10px] font-mono text-zinc-500 w-3 text-center">()</span>
          <Handle
            id="evals"
            type="source"
            position={Position.Right}
            className="workflow-port-handle"
            style={{ right: -16, top: '50%' }}
            title="Output: Evals (summary)"
          />
        </div>
      </div>
    </WorkflowNodeFrame>
  );
};
