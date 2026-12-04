import type { WorkflowDefinition, WorkflowNode, WorkflowVariableItem } from '@api-lab/api-types';

/**
 * Variable scoping for workflows with several Start nodes.
 *
 * Each Start node (entry point) owns an isolated variable scope seeded with the workflow-level
 * variables plus its own Start variables. Extract / script updates made by nodes reached from
 * that Start node only land in its scope, so two Start nodes can set the same variable name to
 * different values without clobbering each other. Entry nodes that are not Start nodes (e.g. a
 * listener without incoming edges) share the workflow-level scope.
 */

export const WORKFLOW_GLOBAL_SCOPE_ID = '__workflow__';

export interface WorkflowVariableScopeInfo {
  scopeId: string;
  startNodeId?: string;
  startNodeLabel?: string;
}

export const GLOBAL_VARIABLE_SCOPE: WorkflowVariableScopeInfo = Object.freeze({
  scopeId: WORKFLOW_GLOBAL_SCOPE_ID,
});

export function resolveEntryScope(entry: WorkflowNode): WorkflowVariableScopeInfo {
  if (entry.type === 'start') {
    return {
      scopeId: entry.id,
      startNodeId: entry.id,
      startNodeLabel: entry.data?.label || 'Start',
    };
  }
  return GLOBAL_VARIABLE_SCOPE;
}

function applyItems(target: Record<string, string>, items: WorkflowVariableItem[] | undefined) {
  for (const item of items || []) {
    if (item.enabled === false) continue;
    const key = item.key?.trim();
    if (!key) continue;
    target[key] = item.value ?? '';
  }
}

/**
 * Initial variables for a scope: workflow variables, then the Start node's own variables.
 * The global scope (non-Start entries) sees every Start node's variables, matching the
 * pre-scoping behaviour for single-Start workflows.
 */
export function buildScopeInitialVariables(
  definition: Pick<WorkflowDefinition, 'nodes' | 'variables'>,
  scope: WorkflowVariableScopeInfo
): Record<string, string> {
  const vars: Record<string, string> = {};
  applyItems(vars, definition.variables);
  for (const node of definition.nodes || []) {
    if (node.type !== 'start') continue;
    if (scope.startNodeId && node.id !== scope.startNodeId) continue;
    applyItems(vars, node.data?.variables);
  }
  return vars;
}

/**
 * Key under which a runtime variable entry is stored. Workflow-level variables keep their plain
 * key; Start-scoped variables are namespaced so equal names from different Start nodes coexist.
 */
export function scopedVariableEntryKey(key: string, scope: WorkflowVariableScopeInfo | undefined): string {
  if (!scope?.startNodeId) return key;
  return `${scope.startNodeId}::${key}`;
}

/**
 * Lazily creates and caches one mutable variable record per scope.
 */
export class WorkflowScopeRegistry {
  private readonly scopes = new Map<string, Record<string, string>>();
  private readonly definition: Pick<WorkflowDefinition, 'nodes' | 'variables'>;

  constructor(definition: Pick<WorkflowDefinition, 'nodes' | 'variables'>) {
    this.definition = definition;
  }

  get(scope: WorkflowVariableScopeInfo): Record<string, string> {
    let vars = this.scopes.get(scope.scopeId);
    if (!vars) {
      vars = buildScopeInitialVariables(this.definition, scope);
      this.scopes.set(scope.scopeId, vars);
    }
    return vars;
  }

  snapshot(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {};
    for (const [id, vars] of this.scopes) out[id] = { ...vars };
    return out;
  }
}
