import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppStore } from '../../store/useAppStore';
import {
  describeWorkflowVariableSource,
  expandWorkflowHoverValue,
  resolveVariableHover,
  resolveVariableMeta,
  maskSensitiveValue,
  calculateHoverCardPosition,
  type BoundingBox,
} from '../../utils/variableHover';
import { Z_INDEX } from '../../utils/floatingPosition';
import {
  composeOverlayClassName,
  getPopoverMotionClass,
} from '../../utils/overlayMotion';
import type { VariableResponse } from '@api-lab/api-types';
import type { VariableSource } from '../../utils/variableHighlight';
import { builtinVariables } from '../../utils/template';
import { useWorkflowVariableContext } from './WorkflowVariableContext';
import {
  Lock,
  Eye,
  EyeOff,
  Edit2,
  Copy,
  Check,
  AlertCircle,
  PlusCircle,
} from 'lucide-react';

interface VariableHoverCardProps {
  varName: string;
  rect: BoundingBox;
  variables?: VariableSource | VariableResponse[] | null;
  activeEnv?: { id?: string; name?: string } | null;
  onClose: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

export const VariableHoverCard: React.FC<VariableHoverCardProps> = ({
  varName,
  rect,
  variables,
  activeEnv,
  onClose,
  onMouseEnter,
  onMouseLeave,
}) => {
  const { openEditVariableModal } = useAppStore();
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);

  const workflowVars = useWorkflowVariableContext();
  const resolution = resolveVariableHover(varName, {
    workflow: workflowVars?.lookup,
    variables,
    activeEnv,
  });
  const workflowVar = resolution.kind === 'workflow' ? resolution.workflow : null;
  const meta = resolution.kind === 'environment' ? resolution.meta : resolveVariableMeta(varName, null, activeEnv);

  // A value built from other variables (e.g. `+62812{{ITERATION}}`) also shows what it resolves to.
  const resolvedPreview = workflowVar
    ? expandWorkflowHoverValue(workflowVar.value, workflowVars?.lookup, (key) => {
        const envMeta = resolveVariableMeta(key, variables, activeEnv);
        return envMeta.exists ? envMeta.value : undefined;
      })
    : undefined;

  const builtin = builtinVariables().get(varName);

  const cardWidth = 290;
  const cardHeight = builtin
    ? 80
    : workflowVar
    ? resolvedPreview !== undefined ? 144 : 120
    : meta.exists ? (meta.isLocal ? 150 : 130) : 110;

  const pos = calculateHoverCardPosition(
    rect,
    { width: cardWidth, height: cardHeight },
    {
      width: typeof window !== 'undefined' ? window.innerWidth : 1200,
      height: typeof window !== 'undefined' ? window.innerHeight : 800,
    }
  );

  function handleCopy() {
    const text = workflowVar ? workflowVar.value : meta.value;
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  function handleEdit() {
    openEditVariableModal({
      key: varName,
      // The modal edits the shared value and the local value separately.
      value: meta.isLocal ? meta.sharedValue : meta.value,
      localValue: meta.localValue ?? null,
      isSensitive: meta.isSensitive,
      variableId: meta.id,
      environmentId: meta.environmentId,
      environmentName: meta.environmentName,
    });
    onClose();
  }

  const displayedValue = meta.isSensitive && !revealed
    ? maskSensitiveValue(meta.value)
    : meta.value;

  if (typeof document === 'undefined') return null;

  const wrapperTop = pos.placement === 'bottom' ? Math.max(0, pos.y - 6) : pos.y;
  const paddingTop = pos.placement === 'bottom' ? `${pos.y - wrapperTop}px` : '0px';
  const paddingBottom = pos.placement === 'top' ? '6px' : '0px';

  return createPortal(
    <div
      data-tauri-no-drag=""
      style={{
        position: 'fixed',
        left: `${pos.x}px`,
        top: `${wrapperTop}px`,
        width: `${cardWidth}px`,
        paddingTop,
        paddingBottom,
        zIndex: Z_INDEX.HOVER_CARD,
      }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div
        className={composeOverlayClassName(
          'bg-zinc-950 border border-zinc-800 rounded-md shadow-2xl overflow-hidden font-sans text-xs text-zinc-100 select-none',
          getPopoverMotionClass(pos.placement, 'tooltip')
        )}
      >
        {/* Header */}
      <div className="flex items-center justify-between px-3 py-1.5 bg-zinc-900 border-b border-zinc-800 text-[11px]">
        <div className="flex items-center gap-1.5 font-mono min-w-0">
          <span className="text-secondary font-bold truncate">
            {`{{${varName}}}`}
          </span>
          {meta.isSensitive && (
            <span
              title="Sensitive variable (encrypted at rest)"
              className="flex items-center gap-0.5 px-1 py-0.2 rounded bg-amber-950/60 border border-amber-800/50 text-amber-300 text-[9px] flex-shrink-0"
            >
              <Lock size={9} />
              <span>secret</span>
            </span>
          )}
        </div>

        {builtin ? (
          <span className="text-zinc-400 text-[10px] font-mono flex-shrink-0">built-in</span>
        ) : workflowVar ? (
          <span className="text-zinc-400 text-[10px] font-mono flex-shrink-0">
            {workflowVar.type}
          </span>
        ) : (
          meta.environmentName && (
            <span className="text-zinc-400 text-[10px] font-mono truncate max-w-[100px]">
              {meta.environmentName}
            </span>
          )
        )}
      </div>

      {builtin ? (
        <div className="p-2.5 text-[10px] text-zinc-400">{builtin}. Each use gets its own value on every send.</div>
      ) : workflowVar ? (
        <div className="p-2.5 space-y-1.5">
          <div className="text-[10px] text-zinc-400">{describeWorkflowVariableSource(workflowVar)}</div>
          <div className="flex items-center justify-between bg-zinc-900/80 border border-zinc-800/80 rounded px-2 py-1 font-mono text-[11px] text-zinc-200">
            <span className="truncate flex-1 select-text">
              {workflowVar.value || <span className="text-zinc-500 italic">&lt;empty&gt;</span>}
            </span>
            <button
              type="button"
              onClick={handleCopy}
              disabled={!workflowVar.value}
              className="ml-1.5 p-1 text-zinc-400 hover:text-zinc-200 rounded hover:bg-zinc-800 transition disabled:opacity-30 cursor-pointer flex-shrink-0"
              title="Copy variable value"
            >
              {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
            </button>
          </div>
          {resolvedPreview !== undefined && (
            <div className="flex items-baseline gap-1.5 min-w-0 text-[10px]">
              <span className="text-zinc-400 flex-shrink-0">Resolves to</span>
              <span className="font-mono text-zinc-200 truncate select-text" title={resolvedPreview}>
                {resolvedPreview}
              </span>
            </div>
          )}
          {workflowVar.note && (
            <div className="text-[10px] text-zinc-400">{workflowVar.note}</div>
          )}
          {workflowVar.sourcePath && (
            <div className="font-mono text-[10px] text-zinc-500 truncate" title={workflowVar.sourcePath}>
              {workflowVar.sourcePath}
            </div>
          )}
        </div>
      ) : (
      <div className="p-2.5 space-y-2">
        {meta.exists ? (
          <div>
            <div className="flex items-center justify-between text-[10px] text-zinc-400 mb-1">
              <span className="flex items-center gap-1.5">
                Current value
                {meta.isLocal && (
                  <span
                    className="font-mono text-[9px] uppercase tracking-wider text-primary"
                    title="Your local value overrides the shared value"
                  >
                    local
                  </span>
                )}
              </span>
              {meta.isSensitive && (
                <button
                  type="button"
                  onClick={() => setRevealed(!revealed)}
                  className="flex items-center gap-1 text-primary hover:text-primary-hover font-medium transition cursor-pointer"
                  title={revealed ? 'Mask sensitive value' : 'Show plain value'}
                >
                  {revealed ? <EyeOff size={11} /> : <Eye size={11} />}
                  <span>{revealed ? 'Hide' : 'Reveal'}</span>
                </button>
              )}
            </div>

            <div className="flex items-center justify-between bg-zinc-900/80 border border-zinc-800/80 rounded px-2 py-1 font-mono text-[11px] text-zinc-200">
              <span className="truncate flex-1 select-text">
                {displayedValue || <span className="text-zinc-500 italic">&lt;empty&gt;</span>}
              </span>

              <button
                type="button"
                onClick={handleCopy}
                disabled={!meta.value}
                className="ml-1.5 p-1 text-zinc-400 hover:text-zinc-200 rounded hover:bg-zinc-800 transition disabled:opacity-30 cursor-pointer flex-shrink-0"
                title="Copy variable value"
              >
                {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
              </button>
            </div>
            {meta.isLocal && (
              <div className="mt-1 flex items-center gap-1.5 font-mono text-[10px] text-zinc-500 min-w-0">
                <span className="flex-shrink-0">shared</span>
                <span className="truncate">
                  {meta.isSensitive && !revealed
                    ? maskSensitiveValue(meta.sharedValue ?? '')
                    : meta.sharedValue || '<empty>'}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-rose-300 text-[11px] py-1">
            <AlertCircle size={13} className="flex-shrink-0" />
            <span>Undefined variable in environment</span>
          </div>
        )}

        {/* Footer Actions */}
        <div className="flex items-center justify-end pt-1 border-t border-zinc-900">
          <button
            type="button"
            onClick={handleEdit}
            className="flex items-center gap-1 px-2 py-1 bg-zinc-900 hover:bg-zinc-800 text-zinc-300 hover:text-zinc-100 rounded text-[11px] font-medium border border-zinc-800 hover:border-zinc-700 transition cursor-pointer"
          >
            {meta.exists ? (
              <>
                <Edit2 size={11} className="text-primary" />
                <span>Edit</span>
              </>
            ) : (
              <>
                <PlusCircle size={11} className="text-emerald-400" />
                <span>Define</span>
              </>
            )}
          </button>
        </div>
      </div>
      )}
      </div>
    </div>,
    document.body
  );
};
