import React, { useMemo } from 'react';
import type {
  WorkflowDefinition,
  WorkflowVariableItem,
  WorkflowVariableType,
} from '@api-lab/api-types';
import { Plus, Trash2 } from 'lucide-react';
import { createWorkflowId } from '../../utils/workflowSchema';
import { getWorkflowVariableType } from '../../utils/workflowPersistentVariables';
import { VariableInput } from '../common/VariableInput';
import {
  addWorkflowVariableItem,
  countWorkflowVariables,
  removeWorkflowVariableItem,
  updateWorkflowVariableItem,
  type WorkflowVariableCatalogEntry,
  type WorkflowVariableCatalogGroup,
  type WorkflowVariableOwnerRef,
} from '../../utils/workflowVariableCatalog';

interface WorkflowVariablesPanelProps {
  definition: WorkflowDefinition;
  /** From `buildWorkflowVariableCatalog(definition, runtime)`. */
  groups: WorkflowVariableCatalogGroup[];
  onUpdateDefinition: (updater: (prev: WorkflowDefinition) => WorkflowDefinition) => void;
}

const INPUT =
  'bg-zinc-900 border border-zinc-800 rounded-[4px] px-2 py-1 text-[11px] font-mono text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-zinc-700';
const SELECT =
  'bg-zinc-900 border border-zinc-800 rounded-[4px] px-1 py-1 text-[10px] text-zinc-300 focus:outline-none focus:border-zinc-700 cursor-pointer';

const GroupHeader: React.FC<{ label: string; count: number; action?: React.ReactNode }> = ({
  label,
  count,
  action,
}) => (
  <div className="flex items-center gap-2 pt-1">
    <span className="text-[10px] text-zinc-400 truncate">{label}</span>
    <span className="text-[10px] font-mono text-zinc-600 tabular-nums">{count}</span>
    <span aria-hidden="true" className="h-px flex-1 bg-zinc-800/70" />
    {action}
  </div>
);

const TypeLabel: React.FC<{ type: WorkflowVariableType }> = ({ type }) => (
  <span
    className={`text-[10px] font-mono flex-shrink-0 ${type === 'persistent' ? 'text-primary' : 'text-zinc-500'}`}
    title={
      type === 'persistent'
        ? 'Persistent: survives runs, saved into the workflow'
        : 'Temporary: reset every run'
    }
  >
    {type === 'persistent' ? 'persistent' : 'temporary'}
  </span>
);

/** Editable workflow / Start variable row: key, value, type and (persistent) per-run rule. */
const DefinedVariableRow: React.FC<{
  item: WorkflowVariableItem;
  entry?: WorkflowVariableCatalogEntry;
  owner: WorkflowVariableOwnerRef;
  onUpdateDefinition: WorkflowVariablesPanelProps['onUpdateDefinition'];
}> = ({ item, entry, owner, onUpdateDefinition }) => {
  const type = getWorkflowVariableType(item);
  const update = (patch: Partial<Omit<WorkflowVariableItem, 'id'>>) =>
    onUpdateDefinition((prev) => updateWorkflowVariableItem(prev, owner, item.id, patch));
  const ruleStep = item.rule?.type === 'increment' ? item.rule.step : undefined;

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <input
          value={item.key}
          onChange={(e) => update({ key: e.target.value })}
          placeholder="key"
          aria-label="Variable name"
          className={`w-24 flex-shrink-0 ${INPUT}`}
        />
        <VariableInput
          compact
          value={item.value}
          onChange={(val) => update({ value: val })}
          placeholder="value"
          ariaLabel="Variable value"
          className="flex-1 min-w-0 min-h-[24px] bg-zinc-900 border border-zinc-800 rounded-[4px] focus-within:border-zinc-700"
        />
        <select
          value={type}
          onChange={(e) => update({ type: e.target.value as WorkflowVariableType })}
          aria-label="Variable type"
          title="Temporary: reset every run. Persistent: survives runs and is saved into the workflow."
          className={`w-[76px] flex-shrink-0 ${SELECT}`}
        >
          <option value="temporary">Temporary</option>
          <option value="persistent">Persistent</option>
        </select>
        <button
          type="button"
          onClick={() => onUpdateDefinition((prev) => removeWorkflowVariableItem(prev, owner, item.id))}
          className="p-1 text-zinc-500 hover:text-red-400 flex-shrink-0"
          title="Remove variable"
          aria-label="Remove variable"
        >
          <Trash2 size={11} />
        </button>
      </div>

      {type === 'persistent' && (
        <div className="flex items-center gap-1.5 pl-1 text-[10px] text-zinc-400">
          <span>After each run</span>
          <select
            value={ruleStep !== undefined ? 'increment' : 'none'}
            onChange={(e) =>
              update({ rule: e.target.value === 'increment' ? { type: 'increment', step: 1 } : null })
            }
            aria-label="Rule applied after each run"
            className={SELECT}
          >
            <option value="none">keep value</option>
            <option value="increment">increment by</option>
          </select>
          {ruleStep !== undefined && (
            <input
              type="number"
              value={Number.isFinite(ruleStep) ? ruleStep : 0}
              onChange={(e) => update({ rule: { type: 'increment', step: Number(e.target.value) || 0 } })}
              aria-label="Increment step"
              className={`w-14 ${INPUT}`}
            />
          )}
        </div>
      )}

      {entry?.lastRunValue !== undefined && (
        <div className="flex items-center gap-1.5 pl-1 font-mono text-[10px] text-zinc-500 min-w-0">
          <span className="flex-shrink-0">last run</span>
          <span className="truncate text-zinc-300" title={entry.lastRunValue}>
            {entry.lastRunValue || '<empty>'}
          </span>
        </div>
      )}
    </div>
  );
};

/** Read-only row for values produced by nodes (extractors) or scripts during the last run. */
const ProducedVariableRow: React.FC<{ entry: WorkflowVariableCatalogEntry }> = ({ entry }) => (
  <div className="flex items-start gap-2 min-w-0 py-0.5">
    <span className="w-24 flex-shrink-0 truncate font-mono text-[11px] text-primary" title={entry.key}>
      {entry.key}
    </span>
    <div className="flex-1 min-w-0">
      {entry.pending ? (
        <div className="text-[10px] text-zinc-400">{entry.note}</div>
      ) : (
        <div className="truncate font-mono text-[11px] text-zinc-200" title={entry.value}>
          {entry.value || <span className="text-zinc-500">&lt;empty&gt;</span>}
        </div>
      )}
      {(entry.sourcePath || entry.sourceDetail) && (
        <div
          className="truncate font-mono text-[10px] text-zinc-500"
          title={entry.sourcePath || entry.sourceDetail}
        >
          {entry.sourcePath || entry.sourceDetail}
        </div>
      )}
    </div>
    <TypeLabel type={entry.type} />
  </div>
);

/**
 * Every variable available in the workflow: workflow-level, per-Start-node, and values
 * extracted / set by nodes (with their last-run value, or when they will be filled).
 */
export const WorkflowVariablesPanel: React.FC<WorkflowVariablesPanelProps> = ({
  definition,
  groups,
  onUpdateDefinition,
}) => {
  const entriesById = useMemo(() => {
    const map = new Map<string, WorkflowVariableCatalogEntry>();
    for (const g of groups) for (const e of g.entries) map.set(e.id, e);
    return map;
  }, [groups]);

  const startNodes = definition.nodes.filter((n) => n.type === 'start');
  const producedGroups = groups.filter((g) => g.origin === 'extracted' || g.origin === 'script');
  const workflowItems = definition.variables || [];
  const total = countWorkflowVariables(groups);

  const addButton = (owner: WorkflowVariableOwnerRef, label: string) => (
    <button
      type="button"
      onClick={() =>
        onUpdateDefinition((prev) => addWorkflowVariableItem(prev, owner, createWorkflowId('var')))
      }
      className="flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 flex-shrink-0"
      title={label}
    >
      <Plus size={10} />
      Add
    </button>
  );

  return (
    <div className="space-y-2 border-t border-zinc-800/70 pt-3">
      <div className="flex items-center gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
          Workflow Variables
        </span>
        <span className="text-[10px] font-mono text-zinc-500 tabular-nums">{total}</span>
      </div>
      <p className="text-[11px] text-zinc-500">
        Override environment variables during runs. Temporary values reset every run; persistent
        values are saved into the workflow after each run. A script write
        (<code className="font-mono text-zinc-400">pm.workflow.variables.set</code>) wins over the
        rule for that run.
      </p>

      <GroupHeader
        label="Workflow"
        count={workflowItems.length}
        action={addButton({}, 'Add workflow variable')}
      />
      {workflowItems.length === 0 ? (
        <p className="text-[11px] text-zinc-600">No workflow variables.</p>
      ) : (
        <div className="space-y-1.5">
          {workflowItems.map((item) => (
            <DefinedVariableRow
              key={item.id}
              item={item}
              entry={entriesById.get(`workflow:${item.id}`)}
              owner={{}}
              onUpdateDefinition={onUpdateDefinition}
            />
          ))}
        </div>
      )}

      {startNodes.map((node) => {
        const items = node.data.variables || [];
        const owner = { startNodeId: node.id };
        return (
          <React.Fragment key={node.id}>
            <GroupHeader
              label={`Start · ${node.data.label || 'Start'}`}
              count={items.length}
              action={addButton(owner, `Add variable to ${node.data.label || 'Start'}`)}
            />
            {items.length === 0 ? (
              <p className="text-[11px] text-zinc-600">No Start variables.</p>
            ) : (
              <div className="space-y-1.5">
                {items.map((item) => (
                  <DefinedVariableRow
                    key={item.id}
                    item={item}
                    entry={entriesById.get(`start:${node.id}:${item.id}`)}
                    owner={owner}
                    onUpdateDefinition={onUpdateDefinition}
                  />
                ))}
              </div>
            )}
          </React.Fragment>
        );
      })}

      {producedGroups.map((group) => (
        <React.Fragment key={group.id}>
          <GroupHeader
            label={group.origin === 'extracted' ? `Extracted · ${group.label}` : group.label}
            count={group.entries.length}
          />
          <div className="space-y-0.5">
            {group.entries.map((entry) => (
              <ProducedVariableRow key={entry.id} entry={entry} />
            ))}
          </div>
        </React.Fragment>
      ))}
    </div>
  );
};
