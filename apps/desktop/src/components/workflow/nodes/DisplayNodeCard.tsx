import React, { useState } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { WorkflowDisplayFormat, WorkflowNode } from '@api-lab/api-types';
import { Check, ChevronDown, Copy, Info, Monitor } from 'lucide-react';
import { countNodeOverrides } from '../../../utils/workflowRequestBuilders';
import {
  WORKFLOW_DISPLAY_FORMAT_OPTIONS,
  normalizeWorkflowDisplayFormat,
} from '../../../utils/workflowSchema';
import {
  buildDisplayFormatPatch,
  formatDisplayRowsText,
} from '../../../utils/workflowDisplayScript';
import { DisplayRowList } from './DisplayRowList';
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
  const { onUpdateNodeData } = useWorkflowCanvasActions();
  const [copied, setCopied] = useState(false);

  const format: WorkflowDisplayFormat = normalizeWorkflowDisplayFormat(data.display_format);
  const isCustom = format === 'custom';
  const wrapLines = data.display_wrap !== false;
  const live = data.liveState;
  const output = live?.output;
  const tests = output?.tests || live?.assertions || [];

  const showTestsMode =
    format === 'tests' || (format === 'auto' && tests.length > 0);
  const passedCount = tests.filter((t) => t.passed).length;
  const totalCount = tests.length;
  const allPassed = totalCount > 0 && passedCount === totalCount;

  const customRows = isCustom ? output?.display_rows ?? [] : [];
  const customError = isCustom ? output?.error : undefined;

  const inputTitle = isCustom
    ? 'Custom'
    : showTestsMode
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
    const payload = isCustom
      ? formatDisplayRowsText(customRows)
      : showTestsMode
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
      settingsCount={settingsCount}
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
              onUpdateNodeData(
                id,
                buildDisplayFormatPatch(e.target.value as WorkflowDisplayFormat, data)
              )
            }
            className="appearance-none bg-transparent hover:bg-zinc-850 rounded pl-1 pr-4 py-0.5 text-[11px] text-zinc-300 focus:outline-none cursor-pointer transition-colors"
          >
            {WORKFLOW_DISPLAY_FORMAT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value} className="bg-zinc-900 text-zinc-200">
                {o.label}
              </option>
            ))}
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
          {isCustom && live && live.status !== 'idle' ? (
            <span
              className={`text-[10px] font-mono tabular-nums ${
                customError ? 'text-red-400' : 'text-zinc-400'
              }`}
            >
              {customError
                ? 'Script error'
                : `${customRows.length} row${customRows.length === 1 ? '' : 's'}`}
            </span>
          ) : showTestsMode && totalCount > 0 ? (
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
              title={isCustom ? 'Copy all rows' : 'Copy displayed output'}
              aria-label={isCustom ? 'Copy all rows' : 'Copy displayed output'}
            >
              {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
            </button>
          )}
        </div>
      </div>

      {/* Live Output Viewport */}
      <div className="nodrag nowheel flex-1 min-h-[72px] overflow-auto px-3 py-2 bg-zinc-950/60 rounded-b-[5px] select-text">
        {!live || live.status === 'idle' ? (
          <div className="h-full flex items-center justify-center text-[11px] text-zinc-500 text-center px-2">
            {isCustom && !(data.display_script || '').trim()
              ? 'Add a display script in node settings'
              : 'Run workflow to display live results'}
          </div>
        ) : isCustom ? (
          <DisplayRowList rows={customRows} error={customError} wrap={wrapLines} />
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
    </WorkflowNodeFrame>
  );
};
