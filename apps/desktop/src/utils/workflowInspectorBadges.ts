import type { WorkflowNodeData, WorkflowNodeType } from '@api-lab/api-types';

/**
 * Count badges for the workflow node settings (inspector) panel.
 *
 * Every function here is pure: it only reads a node's type + data and returns
 * how many entries the user has filled in / overridden, so the panel can show
 * compact counts on its tabs and on the Inputs sub-tabs.
 */

export type InspectorInputSubTab = 'general' | 'params' | 'headers' | 'body' | 'auth';
export type InspectorTabId = 'config' | 'inputs' | 'scripts' | 'assert' | 'output';

export type InputSubTabCounts = Record<InspectorInputSubTab, number>;

type KeyValueRows = [string, string, boolean?][] | undefined;

const isGrpcType = (type: WorkflowNodeType) => type === 'grpc_unary' || type === 'grpc_stream';

const hasText = (value: unknown): boolean =>
  typeof value === 'string' ? value.trim().length > 0 : false;

/**
 * Number of key/value override rows that actually carry a key.
 * `replace` mode with no keyed rows still overrides (it strips every inherited
 * entry), so it counts as one override.
 */
export function countKeyValueOverrides(rows: KeyValueRows, mode?: string): number {
  const keyed = (rows || []).filter((row) => Array.isArray(row) && hasText(row[0])).length;
  if (keyed === 0 && mode === 'replace') return 1;
  return keyed;
}

/** Body overrides as a whole: either the node replaces the body or it does not. */
export function isBodyOverridden(data: WorkflowNodeData): boolean {
  if (data.override_body_type && data.override_body_type !== 'inherit') return true;
  if (data.override_body_enabled === true) return true;
  if (hasText(data.override_body)) return true;
  if ((data.multipart_bindings || []).length > 0) return true;
  if (hasText(data.binary_file_id)) return true;
  return false;
}

/** Auth overrides as a whole: anything other than `inherit` is an override. */
export function isAuthOverridden(data: WorkflowNodeData): boolean {
  const authType = data.override_auth?.auth_type;
  return Boolean(authType) && authType !== 'inherit';
}

/** Per-sub-tab override counts for the Inputs tab of an endpoint node. */
export function countInputSubTabOverrides(
  nodeType: WorkflowNodeType,
  data: WorkflowNodeData
): InputSubTabCounts {
  const counts: InputSubTabCounts = { general: 0, params: 0, headers: 0, body: 0, auth: 0 };
  const timeout = data.override_timeout_ms !== undefined && data.override_timeout_ms !== null ? 1 : 0;

  if (nodeType === 'http_request') {
    counts.general = (hasText(data.override_method) ? 1 : 0) + (hasText(data.override_url) ? 1 : 0) + timeout;
    counts.params =
      countKeyValueOverrides(data.override_query_params, data.override_query_params_mode) +
      countKeyValueOverrides(data.override_path_variables);
    counts.headers = countKeyValueOverrides(data.override_headers, data.override_headers_mode);
    counts.body = isBodyOverridden(data) ? 1 : 0;
    counts.auth = isAuthOverridden(data) ? 1 : 0;
    return counts;
  }

  if (isGrpcType(nodeType)) {
    counts.general =
      (hasText(data.override_server_address) ? 1 : 0) +
      (typeof data.override_use_tls === 'boolean' ? 1 : 0) +
      timeout;
    counts.headers = countKeyValueOverrides(data.override_metadata, data.override_metadata_mode);
    counts.body = hasText(data.override_payload) ? 1 : 0;
    counts.auth = isAuthOverridden(data) ? 1 : 0;
    return counts;
  }

  if (nodeType === 'fix_session') {
    counts.general = [
      data.override_fix_host,
      data.override_fix_port,
      data.override_sender_comp_id,
      data.override_target_comp_id,
    ].filter(hasText).length;
  }

  return counts;
}

export function countInputOverrides(nodeType: WorkflowNodeType, data: WorkflowNodeData): number {
  const c = countInputSubTabOverrides(nodeType, data);
  return c.general + c.params + c.headers + c.body + c.auth;
}

/** Pre / post script slots that no longer inherit from the endpoint. */
export function countScriptOverrides(data: WorkflowNodeData): number {
  const pre = data.pre_script_mode && data.pre_script_mode !== 'inherit' ? 1 : 0;
  const beforeRes =
    data.before_response_script_mode && data.before_response_script_mode !== 'inherit' ? 1 : 0;
  const post = data.post_script_mode && data.post_script_mode !== 'inherit' ? 1 : 0;
  const disabledInherited = data.disabled_inherited_scripts?.length ? 1 : 0;
  return pre + beforeRes + post + disabledInherited;
}

export interface VarsAssertCounts {
  variables: number;
  assertions: number;
}

/** Extractors (variables) and assertions shown on the "Vars & Assert" tab. */
export function countVarsAndAsserts(
  nodeType: WorkflowNodeType,
  data: WorkflowNodeData
): VarsAssertCounts {
  const showsExtractors =
    nodeType === 'http_request' ||
    isGrpcType(nodeType) ||
    nodeType === 'fix_session' ||
    nodeType === 'transform';
  const variables = showsExtractors
    ? (data.extractors || []).filter((ext) => hasText(ext.variable) || hasText(ext.source)).length
    : 0;
  const assertions =
    (data.rules || []).length + (hasText(data.assertion_script) ? 1 : 0);
  return { variables, assertions };
}

/**
 * Badge counts for the top-level inspector tabs. Tabs with nothing filled in
 * are omitted (callers render no badge for a missing / zero entry).
 */
export function getInspectorTabCounts(
  nodeType: WorkflowNodeType,
  data: WorkflowNodeData
): Partial<Record<InspectorTabId, number>> {
  const result: Partial<Record<InspectorTabId, number>> = {};
  const inputs = countInputOverrides(nodeType, data);
  if (inputs > 0) result.inputs = inputs;
  const scripts = countScriptOverrides(data);
  if (scripts > 0) result.scripts = scripts;
  const { variables, assertions } = countVarsAndAsserts(nodeType, data);
  if (variables + assertions > 0) result.assert = variables + assertions;
  return result;
}

/** Short tooltip describing a tab's badge, e.g. "2 variables, 1 assertion". */
export function describeVarsAssertCount(counts: VarsAssertCounts): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return `${plural(counts.variables, 'variable')}, ${plural(counts.assertions, 'assertion')}`;
}
