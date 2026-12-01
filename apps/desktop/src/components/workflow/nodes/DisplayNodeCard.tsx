import React, { useState } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { WorkflowDisplayFormat, WorkflowNode } from '@api-lab/api-types';
import { Check, ChevronDown, Copy, Info, Monitor, Plus } from 'lucide-react';
import { countNodeOverrides } from '../../../utils/workflowRequestBuilders';
import { useWorkflowCanvasActions } from '../WorkflowCanvasContext';
import type { WorkflowCanvasNodeData } from '../WorkflowNodeCard';
import { WorkflowNodeFrame } from '../WorkflowNodeFrame';

interface DisplayNodeCardProps {
  id: string;
  data: WorkflowCanvasNodeData;
  selected: boolean;
  width?: number;
  height?: number;
}

export const DisplayNodeCard: React.FC<DisplayNodeCardProps> = ({
  id,
  data,
  selected,
  width,
  height,
}) => {
  const { onUpdateNodeData, onOpenNodeSettings } = useWorkflowCanvasActions();
  const [copied, setCopied] = useState(false);

  const format: WorkflowDisplayFormat = data.display_format || 'auto';
  const wrapLines = data.display_wrap !== false;
  const live = data.liveState;
  const output = live?.output;
  const tests = output?.tests || live?.assertions || [];

  const showTestsMode =
    format === 'tests' || (format === 'auto' && tests.length > 0);
  const passedCount = tests.filter((t) => t.passed).length;
  const totalCount = tests.length;
  const allPassed = totalCount > 0 && passedCount === totalCount;

  const inputTitle = showTestsMode
    ? 'Tests'
    : output?.source_port === 'result'
    ? 'Result'
    : 'Output';

  const formattedText = (() => {
    if (!output) return '';
    if (output.fix_message) return output.fix_message.raw;
    if (format === 'text') {
      return typeof output.body === 'string'
        ? output.body
        : output.body_text ?? JSON.stringify(output.body ?? null, null, 2);
    }
    if (output.body !== undefined && output.body !== null) {
      if (typeof output.body === 'string') return output.body;
      try {
        return JSON.stringify(output.body, null, 2);
      } catch {
        return String(output.body);
      }
    }
    return output.body_text || output.error || '';
  })();

  const tableEntries: Array<[string, string]> = (() => {
    if (format !== 'table' || !output?.body || typeof output.body !== 'object') return [];
    return Object.entries(output.body).slice(0, 40).map(([k, v]) => [
      k,
      typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''),
    ]);
  })();

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    const payload = showTestsMode
      ? tests.map((t) => `${t.passed ? 'PASSED' : 'FAILED'}: ${t.name}${t.error ? ` (${t.error})` : ''}`).join('\n')
      : formattedText;
    if (!payload) return;
    navigator.clipboard?.writeText(payload).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    }).catch(() => {});
  };

  const settingsCount = countNodeOverrides({
    id,
    type: 'display',
    position: { x: 0, y: 0 },
    data,
  } as WorkflowNode);

  return (
    <WorkflowNodeFrame
      nodeId={id}
      nodeType="display"
      selected={selected}
      width={width}
      height={height}
      liveState={live}
    >
      {/* Header Row */}
      <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between gap-2 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Monitor size={13} className="text-zinc-300 flex-shrink-0" />
          <span className="text-xs font-semibold text-zinc-100 truncate">
            {data.label || 'Display'}
          </span>
        </div>

        <div className="relative flex items-center gap-1 nodrag flex-shrink-0">
          <Info size={11} className="text-zinc-500" />
          <select
            aria-label="Display format"
            value={format}
            onChange={(e) =>
              onUpdateNodeData(id, { display_format: e.target.value as WorkflowDisplayFormat })
            }
            className="appearance-none bg-transparent hover:bg-zinc-850 rounded pl-1 pr-4 py-0.5 text-[11px] text-zinc-300 focus:outline-none cursor-pointer transition-colors"
          >
            <option value="auto" className="bg-zinc-900 text-zinc-200">
              Text (Auto)
            </option>
            <option value="tests" className="bg-zinc-900 text-zinc-200">
              Tests
            </option>
            <option value="json" className="bg-zinc-900 text-zinc-200">
              JSON
            </option>
            <option value="table" className="bg-zinc-900 text-zinc-200">
              Table
            </option>
            <option value="text" className="bg-zinc-900 text-zinc-200">
              Raw Text
            </option>
          </select>
          <ChevronDown
            size={10}
            className="pointer-events-none absolute right-1 text-zinc-500"
          />
        </div>
      </div>

      {/* Input Port Sub-Header Row */}
      <div className="relative h-7 px-3 border-b border-zinc-800/70 flex items-center justify-between gap-2 flex-shrink-0">
        <Handle
          id="in"
          type="target"
          position={Position.Left}
          className="workflow-port-handle"
          style={{ top: '50%' }}
          title="Display input"
        />
        <span className="text-[11px] font-semibold text-zinc-200">{inputTitle}</span>

        <div className="flex items-center gap-1.5">
          {showTestsMode && totalCount > 0 ? (
            <span
              className={`text-[11px] font-mono font-semibold tabular-nums ${
                allPassed ? 'text-emerald-400' : 'text-red-400'
              }`}
            >
              Passed {passedCount}/{totalCount}
            </span>
          ) : live && live.status !== 'idle' ? (
            <span className="text-[10px] font-mono text-zinc-400 truncate max-w-[130px] tabular-nums">
              {live.detail}
            </span>
          ) : null}

          {output && (
            <button
              type="button"
              onClick={handleCopy}
              className="nodrag p-0.5 text-zinc-500 hover:text-zinc-200 transition-colors"
              title="Copy displayed output"
            >
              {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
            </button>
          )}
        </div>
      </div>

      {/* Live Output Viewport */}
      <div className="nodrag nowheel flex-1 min-h-[72px] overflow-auto px-3 py-2 bg-zinc-950/60 select-text">
        {!live || live.status === 'idle' ? (
          <div className="h-full flex items-center justify-center text-[11px] text-zinc-500 text-center px-2">
            Run workflow to display live results
          </div>
        ) : showTestsMode ? (
          <div className="space-y-1.5">
            {tests.map((test, idx) => (
              <div
                key={`${test.id}-${idx}`}
                className="flex flex-col gap-0.5 text-[11px]"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className={`px-1.5 py-0.5 rounded-[3px] text-[9px] font-mono font-bold tracking-wide uppercase flex-shrink-0 ${
                      test.passed
                        ? 'bg-emerald-600/25 text-emerald-300 border border-emerald-500/40'
                        : 'bg-red-600/25 text-red-300 border border-red-500/40'
                    }`}
                  >
                    {test.passed ? 'PASSED' : 'FAILED'}
                  </span>
                  <span className="text-zinc-200 truncate">{test.name}</span>
                </div>
                {!test.passed && test.error && (
                  <span className="text-[10px] font-mono text-red-400 pl-14 break-words">
                    {test.error}
                  </span>
                )}
              </div>
            ))}
          </div>
        ) : format === 'table' && tableEntries.length > 0 ? (
          <div className="divide-y divide-zinc-800/70 text-[11px] font-mono">
            {tableEntries.map(([k, v]) => (
              <div key={k} className="py-1 flex items-start gap-2">
                <span className="text-zinc-400 flex-shrink-0 max-w-[40%] truncate">{k}</span>
                <span className="text-zinc-200 break-all">{v}</span>
              </div>
            ))}
          </div>
        ) : (
          <pre
            className={`m-0 font-mono text-[11px] text-zinc-200 leading-[1.45] ${
              wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
            }`}
          >
            {formattedText || '(empty output)'}
          </pre>
        )}
      </div>

      {/* Footer */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onOpenNodeSettings(id, 'config');
        }}
        className="nodrag w-full h-8 px-3 border-t border-zinc-800/80 rounded-b-[5px] flex items-center gap-1.5 text-[11px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-850/60 transition-colors flex-shrink-0"
      >
        <Plus size={12} />
        <span>Additional settings ({settingsCount})</span>
      </button>
    </WorkflowNodeFrame>
  );
};
