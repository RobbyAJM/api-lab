import type {
  WorkflowDefinition,
  WorkflowVariableItem,
  WorkflowVariableRule,
  WorkflowVariableType,
} from '@api-lab/api-types';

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
  if (!rule) return null;
  if (rule.type === 'increment') {
    const step = Number(rule.step);
    if (!Number.isFinite(step) || step === 0) return null;
    return step > 0 ? `+${step} per run` : `${step} per run`;
  }
  return null;
}

export type ApplyRuleResult = { ok: true; value: string } | { ok: false; reason: string };

/** Applies a built-in rule to a value. Returns `ok: false` (value unchanged) when it can't. */
export function applyVariableRule(value: string, rule: WorkflowVariableRule | null | undefined): ApplyRuleResult {
  if (!rule) return { ok: false, reason: 'no rule' };
  if (rule.type === 'increment') {
    const step = Number(rule.step);
    if (!Number.isFinite(step) || step === 0) return { ok: false, reason: 'step is 0' };
    const trimmed = (value ?? '').trim();
    const current = trimmed === '' ? 0 : Number(trimmed);
    if (!Number.isFinite(current)) {
      return { ok: false, reason: `"${value}" is not a number` };
    }
    // Avoid binary float noise such as 0.1 + 0.2 = 0.30000000000000004.
    const next = Number((current + step).toPrecision(15));
    return { ok: true, value: String(next) };
  }
  return { ok: false, reason: 'unknown rule' };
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

interface PersistentTarget extends PersistentVariableOwner {
  item: WorkflowVariableItem;
  key: string;
}

function collectPersistentTargets(definition: Pick<WorkflowDefinition, 'nodes' | 'variables'>) {
  const workflowLevel = new Map<string, PersistentTarget>();
  const perStart = new Map<string, Map<string, PersistentTarget>>();
  const all: PersistentTarget[] = [];

  const add = (items: WorkflowVariableItem[] | undefined, map: Map<string, PersistentTarget>, startNodeId?: string) => {
    for (const item of items || []) {
      if (item.enabled === false || !isPersistentVariable(item)) continue;
      const key = item.key?.trim();
      if (!key) continue;
      const target: PersistentTarget = { item, key, startNodeId };
      // Later duplicates win, matching how the runner seeds variables.
      const prev = map.get(key);
      if (prev) all.splice(all.indexOf(prev), 1);
      map.set(key, target);
      all.push(target);
    }
  };

  add(definition.variables, workflowLevel);
  for (const node of definition.nodes || []) {
    if (node.type !== 'start') continue;
    const map = new Map<string, PersistentTarget>();
    add(node.data?.variables, map, node.id);
    perStart.set(node.id, map);
  }
  return { workflowLevel, perStart, all };
}

/**
 * Resolves which persistent variable a script write targets: the Start node's own persistent
 * variable when the script ran in that Start node's scope, else the workflow-level one.
 */
function resolveScriptTarget(
  targets: ReturnType<typeof collectPersistentTargets>,
  set: WorkflowScriptVariableSet
): PersistentTarget | undefined {
  const key = set.key?.trim();
  if (!key) return undefined;
  if (set.startNodeId) {
    const own = targets.perStart.get(set.startNodeId)?.get(key);
    if (own) return own;
  }
  return targets.workflowLevel.get(key);
}

/**
 * Computes the write-back for persistent variables after a run (see the module docs for the
 * precedence rule). `definition` is the definition the run started with.
 */
export function computePersistentVariableUpdates(
  definition: Pick<WorkflowDefinition, 'nodes' | 'variables'>,
  scriptSets: WorkflowScriptVariableSet[]
): PersistentVariableComputation {
  const targets = collectPersistentTargets(definition);
  const scriptValues = new Map<PersistentTarget, string>();
  for (const set of scriptSets) {
    const target = resolveScriptTarget(targets, set);
    if (target) scriptValues.set(target, String(set.value ?? ''));
  }

  const updates: PersistentVariableUpdate[] = [];
  const warnings: string[] = [];
  for (const target of targets.all) {
    const previous = target.item.value ?? '';
    const base = { itemId: target.item.id, key: target.key, previous, startNodeId: target.startNodeId };
    if (scriptValues.has(target)) {
      const next = scriptValues.get(target) as string;
      if (next !== previous) updates.push({ ...base, next, reason: 'script' });
      continue;
    }
    if (!target.item.rule) continue;
    const applied = applyVariableRule(previous, target.item.rule);
    if (applied.ok) {
      if (applied.value !== previous) updates.push({ ...base, next: applied.value, reason: 'rule' });
    } else if (applied.reason !== 'step is 0') {
      warnings.push(`Rule for "${target.key}" skipped: ${applied.reason}`);
    }
  }
  return { updates, warnings };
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
  const how = update.reason === 'script' ? 'set by script' : 'rule';
  return `${update.key}: ${update.previous || '<empty>'} → ${update.next} (${how})`;
}
