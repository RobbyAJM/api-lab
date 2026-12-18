import type {
  WorkflowDefinition,
  WorkflowVariableItem,
  WorkflowVariableRule,
  WorkflowVariableType,
} from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';

/**
 * Persistent workflow variables.
 *
 * A variable (workflow-level or on a Start node) is `temporary` unless its `type` is
 * `persistent`. Temporary variables reset to their defined value every run. Persistent ones are
 * written back into the workflow definition after a run, so the next run (and collaborators, via
 * the normal save / collab path) start from the new value.
 *
 * A persistent value can change in two ways:
 *  1. `pm.workflow.variables.set(key, value)` from any workflow script during the run.
 *  2. Its optional built-in rule (e.g. "increment by N"), applied once after the run.
 *
 * Precedence: when a script set the variable during the run, the script value is written back
 * and the rule is SKIPPED for that run (an explicit script write beats the automatic rule). When
 * several scripts set it, the last write wins. Otherwise the rule is applied to the value the run
 * started with.
 */

export function getWorkflowVariableType(
  item: Pick<WorkflowVariableItem, 'type'> | null | undefined
): WorkflowVariableType {
  return item?.type === 'persistent' ? 'persistent' : 'temporary';
}

export function isPersistentVariable(item: Pick<WorkflowVariableItem, 'type'> | null | undefined): boolean {
  return getWorkflowVariableType(item) === 'persistent';
}

/**
 * Canonical form for dirty checks: drops the implicit `type: 'temporary'` default and any rule
 * on a temporary variable, so definitions saved before variable types never look modified.
 */
export function canonicalizeWorkflowVariableItem(item: WorkflowVariableItem): WorkflowVariableItem {
  const { type, rule, ...rest } = item;
  if (getWorkflowVariableType(item) !== 'persistent') return rest;
  return rule ? { ...rest, type: 'persistent', rule } : { ...rest, type: 'persistent' };
}

export function describeVariableRule(rule: WorkflowVariableRule | null | undefined): string | null {
  return unwrapAppLogic(appLogic.workflowDescribeRule(JSON.stringify(rule ?? null)));
}

export type ApplyRuleResult = { ok: true; value: string } | { ok: false; reason: string };

/** Applies a built-in rule to a value. Returns `ok: false` (value unchanged) when it can't. */
export function applyVariableRule(value: string, rule: WorkflowVariableRule | null | undefined): ApplyRuleResult {
  return unwrapAppLogic(appLogic.workflowApplyRule(value ?? '', JSON.stringify(rule ?? null)));
}

/** One `pm.workflow.variables.set` call recorded during a run. */
export interface WorkflowScriptVariableSet {
  key: string;
  value: string;
  /** Start node scope the script ran in (undefined = workflow-level scope). */
  startNodeId?: string;
}

/** Where a persistent variable is defined: the workflow itself or a Start node. */
export interface PersistentVariableOwner {
  /** `undefined` = workflow-level `definition.variables`. */
  startNodeId?: string;
}

export interface PersistentVariableUpdate extends PersistentVariableOwner {
  itemId: string;
  key: string;
  previous: string;
  next: string;
  reason: 'script' | 'rule';
}

export interface PersistentVariableComputation {
  updates: PersistentVariableUpdate[];
  /** Human-readable notes (e.g. a rule that could not be applied). */
  warnings: string[];
}

/** The definition fields persistent variables are read from (no node configuration). */
export function slimVariableDefinition(definition: Pick<WorkflowDefinition, 'nodes' | 'variables'>) {
  return {
    variables: definition.variables,
    nodes: (definition.nodes || []).map((node) => ({
      id: node.id,
      type: node.type,
      data: node.data && { variables: node.data.variables },
    })),
  };
}

/**
 * Computes the write-back for persistent variables after a run (see the module docs for the
 * precedence rule). `definition` is the definition the run started with.
 */
export function computePersistentVariableUpdates(
  definition: Pick<WorkflowDefinition, 'nodes' | 'variables'>,
  scriptSets: WorkflowScriptVariableSet[]
): PersistentVariableComputation {
  return unwrapAppLogic(
    appLogic.workflowPersistentUpdates(
      JSON.stringify({ definition: slimVariableDefinition(definition), scriptSets })
    )
  );
}

function applyToItems(
  items: WorkflowVariableItem[] | undefined,
  byItemId: Map<string, PersistentVariableUpdate>
): WorkflowVariableItem[] | undefined {
  if (!items) return items;
  let changed = false;
  const next = items.map((item) => {
    const update = byItemId.get(item.id);
    if (!update || item.value === update.next) return item;
    changed = true;
    return { ...item, value: update.next };
  });
  return changed ? next : items;
}

/**
 * Writes persistent variable updates into a definition by variable id. Returns the same object
 * when nothing changed (so callers can skip a history entry / save).
 */
export function applyPersistentVariableUpdates<T extends Pick<WorkflowDefinition, 'nodes' | 'variables'>>(
  definition: T,
  updates: PersistentVariableUpdate[]
): T {
  if (updates.length === 0) return definition;
  const workflowUpdates = new Map<string, PersistentVariableUpdate>();
  const startUpdates = new Map<string, Map<string, PersistentVariableUpdate>>();
  for (const u of updates) {
    if (u.startNodeId) {
      let map = startUpdates.get(u.startNodeId);
      if (!map) startUpdates.set(u.startNodeId, (map = new Map()));
      map.set(u.itemId, u);
    } else {
      workflowUpdates.set(u.itemId, u);
    }
  }

  let changed = false;
  const variables = applyToItems(definition.variables, workflowUpdates);
  if (variables !== definition.variables) changed = true;

  let nodes = definition.nodes;
  if (startUpdates.size > 0) {
    nodes = (definition.nodes || []).map((node) => {
      const map = startUpdates.get(node.id);
      if (!map || node.type !== 'start') return node;
      const nextVars = applyToItems(node.data?.variables, map);
      if (nextVars === node.data?.variables) return node;
      changed = true;
      return { ...node, data: { ...node.data, variables: nextVars } };
    });
  }

  if (!changed) return definition;
  return { ...definition, variables, nodes };
}

/** One-line summary per update, for the run console. */
export function formatPersistentVariableUpdate(update: PersistentVariableUpdate): string {
  return appLogic.workflowFormatPersistentUpdate(
    String(update.key),
    String(update.previous ?? ''),
    String(update.next),
    String(update.reason)
  );
}
