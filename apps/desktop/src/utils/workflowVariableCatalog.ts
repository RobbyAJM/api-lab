import type {
  WorkflowDefinition,
  WorkflowVariableItem,
  WorkflowVariableRule,
  WorkflowVariableType,
} from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';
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

export function pendingNoteForNode(label: string): string {
  return `Filled when ${label} runs`;
}

interface BridgedCatalogEntry extends Omit<WorkflowVariableCatalogEntry, 'item'> {
  itemRef?: { nodeIndex?: number; index: number };
}

export function buildWorkflowVariableCatalog(
  definition: Pick<WorkflowDefinition, 'nodes' | 'variables'>,
  runtime?: WorkflowVariableRuntimeView
): WorkflowVariableCatalogGroup[] {
  const nodes = definition.nodes || [];
  const slim = {
    variables: definition.variables,
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.type,
      data: node.data && {
        label: node.data.label,
        variables: node.data.variables,
        extractors: node.data.extractors,
        transform_mode: node.data.transform_mode,
      },
    })),
  };
  const nodeStates = runtime?.nodeStates
    ? Object.fromEntries(Object.entries(runtime.nodeStates).map(([id, state]) => [id, { status: state?.status }]))
    : undefined;
  const groups = unwrapAppLogic<Array<Omit<WorkflowVariableCatalogGroup, 'entries'> & { entries: BridgedCatalogEntry[] }>>(
    appLogic.workflowVariableCatalog(
      JSON.stringify({
        definition: slim,
        runtime: runtime && {
          variables: runtime.variables,
          variableEntries: runtime.variableEntries,
          nodeStates,
        },
      })
    )
  );
  // Entries for defined variables point back at the caller's own definition items.
  const itemsOf = (nodeIndex: number | undefined) =>
    nodeIndex === undefined ? definition.variables : nodes[nodeIndex]?.data?.variables;
  return groups.map((group) => ({
    ...group,
    entries: group.entries.map(({ itemRef, ...entry }) =>
      itemRef ? { ...entry, item: itemsOf(itemRef.nodeIndex)?.[itemRef.index] } : entry
    ),
  }));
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
