import type {
  WorkflowDefinition,
  WorkflowNode,
  WorkflowVariableItem,
  WorkflowVariableRule,
  WorkflowVariableType,
} from '@api-lab/api-types';
import { getWorkflowVariableType } from './workflowPersistentVariables.ts';
import type { WorkflowVariableHoverInfo, WorkflowVariableLookup } from './variableHover.ts';

/**
 * Every variable a workflow makes available, grouped by where it comes from, with the value it
 * currently has (last run when known). Used by the Workflow Variables list in Workflow Settings
 * and by `{{var}}` hover cards in node settings.
 */

export type WorkflowVariableOrigin = 'workflow' | 'start' | 'extracted' | 'script';

export interface WorkflowVariableCatalogEntry {
  /** Unique within the catalog. */
  id: string;
  key: string;
  origin: WorkflowVariableOrigin;
  type: WorkflowVariableType;
  /** Value used right now: last-run value when known (temporary), else the defined value. */
  value: string;
  /** True when no value is known yet (producing node has not run). */
  pending: boolean;
  /** e.g. "Filled when Login runs". Set when `pending`. */
  note?: string;
  /** Value defined in the workflow (workflow / Start variables only). */
  definedValue?: string;
  /** Value at the end of the last run, when it differs from `value`. */
  lastRunValue?: string;
  /** Node that defines (Start) or produces (extractor / script) the value. */
  sourceNodeId?: string;
  sourceNodeLabel?: string;
  /** Extractor source path, e.g. `body.json.token`. */
  sourcePath?: string;
  /** Free-form source from the run log, e.g. `Post-script · Login` (script origin). */
  sourceDetail?: string;
  /** Definition item (workflow / Start variables only), for editing. */
  item?: WorkflowVariableItem;
  rule?: WorkflowVariableRule | null;
}

export interface WorkflowVariableCatalogGroup {
  id: string;
  origin: WorkflowVariableOrigin;
  label: string;
  /** Start node / producing node id. */
  nodeId?: string;
  entries: WorkflowVariableCatalogEntry[];
}

/** Subset of `WorkflowRuntimeSnapshot` (store/useWorkflowRunStore) the catalog reads. */
export interface WorkflowVariableRuntimeView {
  variables?: Record<string, string>;
  variableEntries?: Record<
    string,
    { key: string; value: string; scope: string; source?: string; startNodeId?: string }
  >;
  nodeStates?: Record<string, { status: string }>;
}

const EXTRACTING_NODE_TYPES = new Set<WorkflowNode['type']>([
  'http_request',
  'grpc_unary',
  'grpc_stream',
  'fix_session',
  'transform',
]);

const FINISHED_STATUSES = new Set(['passed', 'failed', 'listening', 'stopped']);

function nodeLabel(node: WorkflowNode): string {
  return node.data?.label?.trim() || node.type;
}

export function pendingNoteForNode(label: string): string {
  return `Filled when ${label} runs`;
}

function nodeHasRun(runtime: WorkflowVariableRuntimeView | undefined, nodeId: string): boolean {
  const status = runtime?.nodeStates?.[nodeId]?.status;
  return Boolean(status && FINISHED_STATUSES.has(status));
}

function extractorsOf(node: WorkflowNode) {
  if (!EXTRACTING_NODE_TYPES.has(node.type)) return [];
  if (node.type === 'transform') {
    const mode = node.data?.transform_mode || 'map';
    if (mode === 'delay' || mode === 'script') return [];
  }
  return (node.data?.extractors || []).filter((r) => r.enabled !== false && r.variable?.trim());
}

function definedEntries(
  items: WorkflowVariableItem[] | undefined,
  origin: 'workflow' | 'start',
  groupId: string,
  lastRun: (key: string) => string | undefined,
  source?: { id: string; label: string }
): WorkflowVariableCatalogEntry[] {
  const out: WorkflowVariableCatalogEntry[] = [];
  for (const item of items || []) {
    if (item.enabled === false) continue;
    const key = item.key?.trim();
    if (!key) continue;
    const type = getWorkflowVariableType(item);
    const definedValue = item.value ?? '';
    const runValue = lastRun(key);
    // Persistent values are written back after a run, so the definition is the current value.
    const value = type === 'temporary' && runValue !== undefined ? runValue : definedValue;
    out.push({
      id: `${groupId}:${item.id}`,
      key,
      origin,
      type,
      value,
      pending: false,
      definedValue,
      lastRunValue: runValue !== undefined && runValue !== value ? runValue : undefined,
      sourceNodeId: source?.id,
      sourceNodeLabel: source?.label,
      item,
      rule: type === 'persistent' ? item.rule ?? null : null,
    });
  }
  return out;
}

export function buildWorkflowVariableCatalog(
  definition: Pick<WorkflowDefinition, 'nodes' | 'variables'>,
  runtime?: WorkflowVariableRuntimeView
): WorkflowVariableCatalogGroup[] {
  const groups: WorkflowVariableCatalogGroup[] = [];
  const runVars = runtime?.variables || {};
  const runEntries = runtime?.variableEntries || {};
  const nodes = definition.nodes || [];
  const known = new Set<string>();

  groups.push({
    id: 'workflow',
    origin: 'workflow',
    label: 'Workflow',
    entries: definedEntries(definition.variables, 'workflow', 'workflow', (k) =>
      Object.prototype.hasOwnProperty.call(runVars, k) ? runVars[k] : undefined
    ),
  });

  for (const node of nodes) {
    if (node.type !== 'start') continue;
    const label = nodeLabel(node);
    const entries = definedEntries(
      node.data?.variables,
      'start',
      `start:${node.id}`,
      (k) => runEntries[`${node.id}::${k}`]?.value,
      { id: node.id, label }
    );
    groups.push({ id: `start:${node.id}`, origin: 'start', label, nodeId: node.id, entries });
  }

  for (const node of nodes) {
    const extractors = extractorsOf(node);
    if (extractors.length === 0) continue;
    const label = nodeLabel(node);
    const ran = nodeHasRun(runtime, node.id);
    const sources = new Set([`Extract · ${node.data?.label}`, `Transform · ${node.data?.label}`]);
    const entries: WorkflowVariableCatalogEntry[] = [];
    for (const rule of extractors) {
      const key = rule.variable.trim();
      let runValue: string | undefined;
      for (const entry of Object.values(runEntries)) {
        if (entry.key === key && entry.source && sources.has(entry.source)) runValue = entry.value;
      }
      if (runValue === undefined && ran && Object.prototype.hasOwnProperty.call(runVars, key)) {
        runValue = runVars[key];
      }
      entries.push({
        id: `extract:${node.id}:${rule.id}`,
        key,
        origin: 'extracted',
        type: 'temporary',
        value: runValue ?? '',
        pending: runValue === undefined,
        note:
          runValue !== undefined
            ? undefined
            : ran
            ? `Not found in the last ${label} run`
            : pendingNoteForNode(label),
        sourceNodeId: node.id,
        sourceNodeLabel: label,
        sourcePath: rule.source?.trim() || undefined,
      });
    }
    groups.push({ id: `extract:${node.id}`, origin: 'extracted', label, nodeId: node.id, entries });
  }

  for (const group of groups) for (const e of group.entries) known.add(e.key);

  // Values the last run set from scripts (pm.variables.set / pm.workflow.variables.set) that
  // are not declared anywhere above.
  const scriptEntries: WorkflowVariableCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const [entryKey, entry] of Object.entries(runEntries)) {
    if (entry.scope !== 'local' || known.has(entry.key) || seen.has(entry.key)) continue;
    seen.add(entry.key);
    const sourceLabel = entry.source?.split(' · ').slice(1).join(' · ') || undefined;
    scriptEntries.push({
      id: `script:${entryKey}`,
      key: entry.key,
      origin: 'script',
      type: 'temporary',
      value: runVars[entry.key] ?? entry.value,
      pending: false,
      sourceNodeLabel: sourceLabel,
      sourceDetail: entry.source,
    });
  }
  if (scriptEntries.length > 0) {
    groups.push({ id: 'script', origin: 'script', label: 'Set by scripts (last run)', entries: scriptEntries });
  }

  return groups.filter((g) => g.entries.length > 0 || g.origin === 'workflow' || g.origin === 'start');
}

/**
 * Looks up a `{{key}}` in the catalog. Order: Start variables, workflow variables, values
 * extracted / set by nodes; among equals, one with a known value wins over a pending one.
 */
export function findWorkflowVariable(
  groups: WorkflowVariableCatalogGroup[],
  key: string
): WorkflowVariableCatalogEntry | undefined {
  const rank: Record<WorkflowVariableOrigin, number> = { start: 0, workflow: 1, extracted: 2, script: 3 };
  let best: WorkflowVariableCatalogEntry | undefined;
  for (const group of groups) {
    for (const entry of group.entries) {
      if (entry.key !== key) continue;
      if (!best) {
        best = entry;
        continue;
      }
      const better =
        (best.pending && !entry.pending) ||
        (best.pending === entry.pending && rank[entry.origin] < rank[best.origin]);
      if (better) best = entry;
    }
  }
  return best;
}

/** Keys the catalog knows about (pending ones included), for highlighting `{{var}}` as defined. */
export function listWorkflowVariableKeys(groups: WorkflowVariableCatalogGroup[]): string[] {
  const keys = new Set<string>();
  for (const group of groups) for (const entry of group.entries) keys.add(entry.key);
  return [...keys];
}

export function countWorkflowVariables(groups: WorkflowVariableCatalogGroup[]): number {
  return groups.reduce((n, g) => n + g.entries.length, 0);
}

export function toWorkflowVariableHoverInfo(entry: WorkflowVariableCatalogEntry): WorkflowVariableHoverInfo {
  return {
    key: entry.key,
    value: entry.value,
    pending: entry.pending,
    note: entry.note,
    type: entry.type,
    origin: entry.origin,
    sourceLabel: entry.sourceNodeLabel,
    sourcePath: entry.sourcePath,
  };
}

/** `{{key}}` -> hover info, for `VariableHoverCard` (see `findWorkflowVariable` for order). */
export function createWorkflowVariableLookup(groups: WorkflowVariableCatalogGroup[]): WorkflowVariableLookup {
  const cache = new Map<string, WorkflowVariableHoverInfo | undefined>();
  return (key) => {
    if (!cache.has(key)) {
      const entry = findWorkflowVariable(groups, key);
      cache.set(key, entry ? toWorkflowVariableHoverInfo(entry) : undefined);
    }
    return cache.get(key);
  };
}

/** Where an editable variable lives: workflow-level (`startNodeId` undefined) or a Start node. */
export interface WorkflowVariableOwnerRef {
  startNodeId?: string;
}

function mapOwnerItems<T extends Pick<WorkflowDefinition, 'nodes' | 'variables'>>(
  definition: T,
  owner: WorkflowVariableOwnerRef,
  fn: (items: WorkflowVariableItem[]) => WorkflowVariableItem[]
): T {
  if (!owner.startNodeId) {
    return { ...definition, variables: fn(definition.variables || []) };
  }
  let found = false;
  const nodes = (definition.nodes || []).map((node) => {
    if (node.id !== owner.startNodeId || node.type !== 'start') return node;
    found = true;
    return { ...node, data: { ...node.data, variables: fn(node.data?.variables || []) } };
  });
  return found ? { ...definition, nodes } : definition;
}

/** Patches one workflow / Start variable by id. Switching to temporary drops the rule. */
export function updateWorkflowVariableItem<T extends Pick<WorkflowDefinition, 'nodes' | 'variables'>>(
  definition: T,
  owner: WorkflowVariableOwnerRef,
  itemId: string,
  patch: Partial<Omit<WorkflowVariableItem, 'id'>>
): T {
  return mapOwnerItems(definition, owner, (items) =>
    items.map((item) => {
      if (item.id !== itemId) return item;
      const next: WorkflowVariableItem = { ...item, ...patch };
      if (patch.type === 'temporary') {
        delete next.type;
        delete next.rule;
      }
      if (next.rule === null) delete next.rule;
      return next;
    })
  );
}

export function removeWorkflowVariableItem<T extends Pick<WorkflowDefinition, 'nodes' | 'variables'>>(
  definition: T,
  owner: WorkflowVariableOwnerRef,
  itemId: string
): T {
  return mapOwnerItems(definition, owner, (items) => items.filter((item) => item.id !== itemId));
}

export function addWorkflowVariableItem<T extends Pick<WorkflowDefinition, 'nodes' | 'variables'>>(
  definition: T,
  owner: WorkflowVariableOwnerRef,
  id: string
): T {
  return mapOwnerItems(definition, owner, (items) => [...items, { id, key: '', value: '', enabled: true }]);
}
