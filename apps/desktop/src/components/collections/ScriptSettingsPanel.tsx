import React, { useMemo, useState } from 'react';
import type { CollectionFolder, CollectionSettings, ScriptPhase } from '@api-lab/api-types';
import { JavaScriptEditor } from '../common/JavaScriptEditor';
import {
  SCRIPT_PHASES,
  SCRIPT_PHASE_LABELS,
  previewScriptChain,
  type ScriptFormState,
  type ScriptSettingsLevel,
} from '../../utils/scriptChain';

interface ScriptSettingsPanelProps {
  value: ScriptFormState;
  onChange: (next: ScriptFormState) => void;
  /** Which settings dialog this is; decides the preview and the "this level" marker. */
  level: ScriptSettingsLevel;
  collection?: { id: string; name: string; settings?: CollectionSettings } | null;
  folders?: CollectionFolder[];
  /** Editor height in px; dialogs differ in width and available room. */
  editorHeight?: number;
}

const PLACEHOLDERS: Record<ScriptPhase, string> = {
  pre_request: '// Runs before every request in this scope (pm.environment, pm.request)',
  before_response: '// Runs after the response arrives, before After Response scripts',
  post_response: '// Tests and response handlers for every request in this scope (pm.test, pm.response)',
};

const SOURCE_LABEL = { collection: 'Collection', folder: 'Folder', request: 'Request' } as const;

/**
 * Scripts tab body for collection and folder settings dialogs: Pre Request /
 * Before Response / After Response sub-tabs, each with code, a priority and the
 * resulting run order (inherited parent scripts included).
 */
export const ScriptSettingsPanel: React.FC<ScriptSettingsPanelProps> = ({
  value,
  onChange,
  level,
  collection,
  folders = [],
  editorHeight = 220,
}) => {
  const [phase, setPhase] = useState<ScriptPhase>('pre_request');
  const entry = value[phase];

  const setEntry = (patch: Partial<typeof entry>) =>
    onChange({ ...value, [phase]: { ...entry, ...patch } });

  const chain = useMemo(
    () => previewScriptChain(collection, folders, level, value, phase),
    [collection, folders, level, value, phase]
  );

  const isOwn = (sourceType: string, sourceId: string) =>
    level.type === 'collection'
      ? sourceType === 'collection'
      : sourceType === 'folder' && sourceId === level.folderId;

  const priorityId = `script-priority-${phase}`;

  return (
    <div className="space-y-2.5 text-xs">
      <div className="flex items-center gap-1 border-b border-zinc-800/80 pb-2 select-none" role="tablist">
        {SCRIPT_PHASES.map((p) => (
          <button
            key={p}
            type="button"
            role="tab"
            aria-selected={phase === p}
            onClick={() => setPhase(p)}
            className={`px-2.5 py-1 rounded text-[11px] font-medium transition flex items-center gap-1.5 ${
              phase === p ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60'
            }`}
          >
            <span>{SCRIPT_PHASE_LABELS[p]}</span>
            {value[p].code.trim() && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
          </button>
        ))}
      </div>

      <div style={{ height: editorHeight }}>
        <JavaScriptEditor
          key={phase}
          value={entry.code}
          onChange={(code) => setEntry({ code })}
          placeholder={PLACEHOLDERS[phase]}
        />
      </div>

      <div className="flex items-center gap-2">
        <label htmlFor={priorityId} className="text-zinc-400 font-medium text-[11px] flex-shrink-0">
          Priority
        </label>
        <input
          id={priorityId}
          type="number"
          step="1"
          placeholder="0"
          title="Whole number, negative allowed (e.g. -100 runs last, 100 runs first). Empty or decimal counts as 0."
          value={entry.priority}
          onChange={(e) => setEntry({ priority: e.target.value })}
          className="w-20 bg-zinc-900 border border-zinc-800 rounded px-2 py-1 font-mono text-xs text-zinc-200 focus:border-primary focus:outline-none"
        />
        <span className="text-[10px] text-zinc-500 leading-snug">
          Higher runs first; negative values run after the default 0. Equal priority: collection → folders → request.
        </span>
      </div>

      <div>
        <div className="text-[10px] font-mono uppercase tracking-wider text-zinc-500 mb-1">Execution order</div>
        {chain.length === 0 ? (
          <div className="text-[11px] text-zinc-500 py-1">
            No {SCRIPT_PHASE_LABELS[phase]} scripts at this level or above. Request scripts still run.
          </div>
        ) : (
          <ol className="border border-zinc-800 rounded divide-y divide-zinc-800/80 font-mono text-[11px]">
            {chain.map((item, index) => {
              const own = isOwn(item.sourceType, item.sourceId);
              return (
                <li key={item.id} className={`flex items-center gap-2 px-2 py-1 ${own ? 'bg-zinc-900' : ''}`}>
                  <span className="w-4 text-right text-zinc-500 tabular-nums">{index + 1}</span>
                  <span className="w-16 text-zinc-500 font-sans">{SOURCE_LABEL[item.sourceType]}</span>
                  <span className={`flex-1 truncate ${own ? 'text-zinc-100' : 'text-zinc-300'}`}>
                    {item.sourceName}
                    {own && <span className="ml-1.5 font-sans text-[10px] text-primary">this level</span>}
                  </span>
                  <span className="text-zinc-400 tabular-nums">p {item.priority}</span>
                </li>
              );
            })}
          </ol>
        )}
        <p className="mt-1 text-[10px] text-zinc-500">
          Each request's own script joins this order using its own priority (default 0).
        </p>
      </div>
    </div>
  );
};
