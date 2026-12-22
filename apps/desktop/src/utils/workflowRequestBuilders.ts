import type {
  Collection,
  CollectionFolder,
  Endpoint,
  FixConnectRequest,
  GrpcExecutionRequest,
  HttpAuth,
  HttpExecutionRequest,
  ScriptPhase,
  WorkflowNode,
  WorkflowNodeData,
} from '@api-lab/api-types';
import { applyCollectionSettingsToGrpc, applyCollectionSettingsToHttp } from './collectionSettings.ts';
import { mergeFolderSettings } from './folderSettings.ts';
import {
  buildEffectiveSwaggerEndpointUrl,
  resolveInheritedGrpcAddress,
  resolveInheritedSwaggerConfig,
} from './folderTree.ts';
import { shouldAutoDetectTls } from './grpcReflectionGenerator.ts';
import { parseJsonWithComments, stripJsonComments } from './jsonComments.ts';
import { convertSwaggerPathToApiPath, interpolatePathVariables } from './pathVariables.ts';
import { normalizeFixEndpointConfig } from './fixSession.ts';
import {
  filterDisabledScripts,
  getRequestScriptPriority,
  resolveScriptChain,
  type RequestScript,
  type ScriptChainEntry,
} from './scriptChain.ts';
import { freezeBuiltins } from './template.ts';
import {
  buildMergedVariableMap,
  interpolateWorkflowJson,
  interpolateWorkflowTemplate,
  type WorkflowExpressionContext,
} from './workflowExpressions.ts';

export interface ResolvedWorkflowFilePayload {
  id: string;
  name: string;
  content_type: string;
  base64: string;
}

export interface EndpointResolutionContext {
  endpoint: Endpoint;
  collection?: Collection;
  folders?: CollectionFolder[];
}

function deleteKeyCaseInsensitive(map: Record<string, string>, key: string): void {
  const lower = key.toLowerCase();
  for (const existing of Object.keys(map)) {
    if (existing.toLowerCase() === lower) {
      delete map[existing];
    }
  }
}

/**
 * Resolves the effective Pre-request JavaScript hook for a workflow node, honoring
 * `pre_script_mode`: `inherit` | `override` | `append` | `disable`.
 */
export function resolveEffectivePreScript(
  node: WorkflowNode,
  endpointConfig?: Record<string, any> | null
): string {
  const data = node.data || {};
  const mode = data.pre_script_mode || 'inherit';
  const inherited = String(endpointConfig?.pre_request_script || '');
  const override = String(data.override_pre_script || '');

  switch (mode) {
    case 'disable':
      return '';
    case 'override':
      return override;
    case 'append':
      return [inherited.trim(), override.trim()].filter(Boolean).join('\n\n');
    case 'inherit':
    default:
      return inherited;
  }
}

/**
 * Resolves the effective Before-response JavaScript hook for a workflow node, honoring
 * `before_response_script_mode`: `inherit` | `override` | `append` | `disable`.
 */
export function resolveEffectiveBeforeResponseScript(
  node: WorkflowNode,
  endpointConfig?: Record<string, any> | null
): string {
  const data = node.data || {};
  const mode = data.before_response_script_mode || 'inherit';
  const inherited = String(endpointConfig?.before_response_script || '');
  const override = String(data.override_before_response_script || '');

  switch (mode) {
    case 'disable':
      return '';
    case 'override':
      return override;
    case 'append':
      return [inherited.trim(), override.trim()].filter(Boolean).join('\n\n');
    case 'inherit':
    default:
      return inherited;
  }
}

/**
 * Resolves the effective Post-response JavaScript hook for a workflow node, honoring
 * `post_script_mode`: `inherit` | `override` | `append` | `disable`.
 */
export function resolveEffectivePostScript(
  node: WorkflowNode,
  endpointConfig?: Record<string, any> | null
): string {
  const data = node.data || {};
  const mode = data.post_script_mode || 'inherit';
  const inherited = String(
    endpointConfig?.post_response_script || endpointConfig?.post_request_script || ''
  );
  const override = String(data.override_post_script || '');

  switch (mode) {
    case 'disable':
      return '';
    case 'override':
      return override;
    case 'append':
      return [inherited.trim(), override.trim()].filter(Boolean).join('\n\n');
    case 'inherit':
    default:
      return inherited;
  }
}

/**
 * Counts how many active overrides, custom scripts, or additional settings are configured
 * on a workflow node (displayed in the `+ Additional settings (N)` card footer).
 */
export function countNodeOverrides(node: WorkflowNode): number {
  const data = node.data || {};
  let count = 0;

  if (node.type === 'display') {
    if (data.display_wrap === false) count++;
    return count;
  }

  if (data.override_method?.trim()) count++;
  if (data.override_url?.trim()) count++;
  if ((data.override_path_variables || []).some(([k]) => Boolean(k?.trim()))) count++;
  if (
    data.override_query_params_mode === 'replace' ||
    (data.override_query_params || []).some(([k]) => Boolean(k?.trim()))
  ) {
    count++;
  }
  if (
    data.override_headers_mode === 'replace' ||
    (data.override_headers || []).some(([k]) => Boolean(k?.trim()))
  ) {
    count++;
  }
  if (
    (data.override_body_type && data.override_body_type !== 'inherit') ||
    data.override_body_enabled === true ||
    Boolean(data.override_body && data.override_body.length > 0) ||
    (data.multipart_bindings || []).length > 0 ||
    Boolean(data.binary_file_id)
  ) {
    count++;
  }
  if (data.override_auth && data.override_auth.auth_type && data.override_auth.auth_type !== 'inherit') {
    count++;
  }
  if (data.override_timeout_ms && data.override_timeout_ms > 0) count++;

  // gRPC overrides
  if (data.override_server_address?.trim()) count++;
  if (data.override_use_tls !== undefined && data.override_use_tls !== null) count++;
  if (
    data.override_metadata_mode === 'replace' ||
    (data.override_metadata || []).some(([k]) => Boolean(k?.trim()))
  ) {
    count++;
  }
  if (data.override_payload && data.override_payload.trim().length > 0) count++;

  // FIX overrides
  if (data.override_fix_host?.trim()) count++;
  if (data.override_fix_port?.trim()) count++;
  if (data.override_sender_comp_id?.trim()) count++;
  if (data.override_target_comp_id?.trim()) count++;

  // Script overrides
  if (data.pre_script_mode && data.pre_script_mode !== 'inherit') count++;
  if (data.before_response_script_mode && data.before_response_script_mode !== 'inherit') count++;
  if (data.post_script_mode && data.post_script_mode !== 'inherit') count++;
  if (data.disabled_inherited_scripts?.length) count++;

  return count;
}

const NODE_SCRIPT_RESOLVERS: Record<ScriptPhase, (node: WorkflowNode, config?: Record<string, any> | null) => string> = {
  pre_request: resolveEffectivePreScript,
  before_response: resolveEffectiveBeforeResponseScript,
  post_response: resolveEffectivePostScript,
};

/**
 * The request slot of a workflow node's chain for `phase`: the node's effective script
 * (inherit / override / append / disable, see the resolvers above) with the bound
 * endpoint's `script_priorities[phase]`. The node's script mode only decides what runs in
 * this slot; collection and folder scripts are switched per entry with
 * `disabled_inherited_scripts`, so "override" and "disable" never drop them.
 */
export function resolveWorkflowNodeRequestScript(
  node: WorkflowNode,
  endpointConfig: Record<string, any> | null | undefined,
  phase: ScriptPhase
): RequestScript | undefined {
  const code = NODE_SCRIPT_RESOLVERS[phase](node, endpointConfig);
  if (!code.trim()) return undefined;
  return { code, priority: getRequestScriptPriority(endpointConfig, phase) };
}

/**
 * Global-script chain of a workflow request node for `phase`: the bound endpoint's
 * collection and ancestor folders plus the node's request slot, ordered by priority.
 * With `includeDisabled` the node's unchecked entries are kept (inspector checkboxes);
 * otherwise they are removed (runner).
 */
export function resolveWorkflowNodeScriptChain(
  node: WorkflowNode,
  resolved: EndpointResolutionContext | null | undefined,
  phase: ScriptPhase,
  options: { includeDisabled?: boolean } = {}
): ScriptChainEntry[] {
  const chain = resolveScriptChain(
    resolved?.collection,
    resolved?.folders || [],
    resolved?.endpoint.folder_id,
    resolveWorkflowNodeRequestScript(node, resolved?.endpoint.config, phase),
    phase
  );
  if (options.includeDisabled) return chain;
  return filterDisabledScripts(chain, node.data?.disabled_inherited_scripts);
}

/** `disabled_inherited_scripts` with `entryId` switched on (`enabled`) or off; `undefined` when empty. */
export function toggleDisabledInheritedScript(
  disabled: readonly string[] | null | undefined,
  entryId: string,
  enabled: boolean
): string[] | undefined {
  const next = new Set(disabled || []);
  if (enabled) next.delete(entryId);
  else next.add(entryId);
  return next.size > 0 ? Array.from(next) : undefined;
}

export function buildWorkflowHttpRequest(
  node: WorkflowNode,
  resolved: EndpointResolutionContext | null,
  ctx: WorkflowExpressionContext,
  filePayloads: Record<string, ResolvedWorkflowFilePayload>,
  connectedFileIds: string[] = [],
  options?: { interpolate?: boolean }
): HttpExecutionRequest {
  const shouldInterpolate = options?.interpolate !== false;
  const interp = (val: string) =>
    shouldInterpolate ? interpolateWorkflowTemplate(val, ctx) : val;

  const cfg = resolved?.endpoint.config || {};
  const data = node.data || {};
  const folders = resolved?.folders || [];
  const collection = resolved?.collection;

  // 1. Resolve URL & Path Variables (node override -> Swagger base URL -> endpoint URL)
  let rawUrl = data.override_url?.trim() || cfg.url || '';
  rawUrl = convertSwaggerPathToApiPath(rawUrl);
  if (!data.override_url?.trim() && resolved) {
    const swagger = resolveInheritedSwaggerConfig(resolved.endpoint, folders, collection?.settings);
    if (swagger.isInherited && swagger.baseUrl) {
      rawUrl = buildEffectiveSwaggerEndpointUrl(rawUrl, swagger.baseUrl, cfg.swagger_path);
    }
  }

  const mergedPathVars: [string, string, string, boolean][] = Array.isArray(cfg.path_variables)
    ? cfg.path_variables.map((row: any) => [
        String(row[0] ?? ''),
        String(row[1] ?? ''),
        String(row[2] ?? ''),
        row[3] !== false,
      ])
    : [];
  for (const [k, v, enabled] of data.override_path_variables || []) {
    const key = k.trim();
    if (!key) continue;
    const idx = mergedPathVars.findIndex(([ek]) => ek === key);
    if (enabled === false) {
      if (idx !== -1) mergedPathVars[idx][3] = false;
    } else if (idx !== -1) {
      mergedPathVars[idx] = [key, v ?? '', mergedPathVars[idx][2], true];
    } else {
      mergedPathVars.push([key, v ?? '', '', true]);
    }
  }
  rawUrl = interpolatePathVariables(rawUrl, mergedPathVars);
  const finalUrl = interp(rawUrl);

  // 2. Resolve Headers (endpoint + merge/replace node overrides with case-insensitive deduplication)
  const headers: Record<string, string> = {};
  if (data.override_headers_mode !== 'replace') {
    if (Array.isArray(cfg.headers_list)) {
      for (const row of cfg.headers_list) {
        if (Array.isArray(row) && String(row[0] || '').trim() && row[3] !== false) {
          headers[interp(String(row[0]).trim())] = interp(String(row[1] ?? ''));
        }
      }
    } else if (cfg.headers && typeof cfg.headers === 'object') {
      const disabled = cfg.header_disabled || {};
      for (const [k, v] of Object.entries(cfg.headers)) {
        if (k.trim() && !disabled[k]) {
          headers[interp(k.trim())] = interp(String(v ?? ''));
        }
      }
    }
  }
  for (const [k, v, enabled] of data.override_headers || []) {
    const resolvedKey = interp(k.trim());
    if (!resolvedKey) continue;
    deleteKeyCaseInsensitive(headers, resolvedKey);
    if (enabled !== false) {
      headers[resolvedKey] = interp(v ?? '');
    }
  }

  // 3. Resolve Query Params (merge overrides matching keys & removes disabled ones; replace swaps all)
  const queryParams: [string, string][] = [];
  const overriddenQueryKeys = new Set<string>(
    (data.override_query_params || [])
      .map(([k]) => interp(k.trim()))
      .filter(Boolean)
  );
  if (data.override_query_params_mode !== 'replace') {
    const rawQuery = Array.isArray(cfg.query_params) ? cfg.query_params : [];
    for (const row of rawQuery) {
      if (Array.isArray(row) && String(row[0] || '').trim() && row[3] !== false) {
        const key = interp(String(row[0]).trim());
        if (overriddenQueryKeys.has(key)) continue;
        queryParams.push([key, interp(String(row[1] ?? ''))]);
      }
    }
  }
  for (const [k, v, enabled] of data.override_query_params || []) {
    const key = interp(k.trim());
    if (key && enabled !== false) {
      queryParams.push([key, interp(v ?? '')]);
    }
  }

  // 4. Resolve Body & PostgreSQL-stored workflow file attachments
  const bodyType =
    data.override_body_type && data.override_body_type !== 'inherit'
      ? data.override_body_type
      : (cfg.body_type || 'json');

  const hasExplicitBodyOverride =
    data.override_body_enabled === true ||
    (data.override_body !== undefined && data.override_body !== '');

  let body: string | undefined;
  if (bodyType === 'none') {
    body = undefined;
  } else if (bodyType === 'multipart') {
    const baseFields: any[] = (() => {
      try {
        const parsed = JSON.parse(cfg.body || '[]');
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })();

    const mergedParts: Record<string, any>[] = [];
    const overriddenNames = new Set<string>();

    // Apply node-level multipart bindings first (can bind workflow files or text)
    for (const binding of data.multipart_bindings || []) {
      if (binding.enabled === false || !binding.field_name?.trim()) continue;
      const fieldName = interp(binding.field_name.trim());
      overriddenNames.add(fieldName);

      if (binding.workflow_file_id && filePayloads[binding.workflow_file_id]) {
        const fp = filePayloads[binding.workflow_file_id];
        mergedParts.push({
          name: fieldName,
          filename: fp.name,
          content_type: fp.content_type || 'application/octet-stream',
          data: fp.base64,
          enabled: true,
        });
      } else if (binding.text_value !== undefined) {
        mergedParts.push({
          name: fieldName,
          value: interp(binding.text_value),
          enabled: true,
        });
      }
    }

    // Include remaining endpoint multipart fields not overridden by the workflow node
    for (const part of baseFields) {
      if (part?.enabled === false || !part?.name?.trim()) continue;
      const name = interp(String(part.name).trim());
      if (overriddenNames.has(name)) continue;
      if (part.data) {
        mergedParts.push({
          name,
          filename: part.filename ? interp(String(part.filename)) : undefined,
          content_type: part.content_type,
          data: part.data,
          enabled: true,
        });
      } else {
        mergedParts.push({
          name,
          value: interp(String(part.value ?? '')),
          enabled: true,
        });
      }
    }

    // Also attach any visually connected `file_asset` nodes not already bound
    const alreadyUsedFiles = new Set(
      (data.multipart_bindings || [])
        .map((b) => b.workflow_file_id)
        .filter((id): id is string => Boolean(id))
    );
    for (const fid of connectedFileIds) {
      if (alreadyUsedFiles.has(fid)) continue;
      const fp = filePayloads[fid];
      if (!fp) continue;
      mergedParts.push({
        name: 'file',
        filename: fp.name,
        content_type: fp.content_type || 'application/octet-stream',
        data: fp.base64,
        enabled: true,
      });
    }

    body = JSON.stringify(mergedParts);
  } else if (bodyType === 'binary') {
    const fileId = data.binary_file_id || connectedFileIds[0];
    if (fileId && filePayloads[fileId]) {
      const fp = filePayloads[fileId];
      body = JSON.stringify({
        filename: fp.name,
        content_type: fp.content_type || 'application/octet-stream',
        data: fp.base64,
      });
    } else if (hasExplicitBodyOverride) {
      body = data.override_body ?? '';
    } else {
      body = cfg.body || '';
    }
  } else {
    const rawBody = hasExplicitBodyOverride
      ? (data.override_body ?? '')
      : String(cfg.body ?? '');
    const stripped = bodyType === 'json' && rawBody ? stripJsonComments(rawBody) : rawBody;
    body = interp(stripped);
  }

  // 5. Resolve Method, Auth & Timeout
  const method = (data.override_method?.trim() || cfg.method || 'GET').toUpperCase();
  const hasAuthOverride =
    Boolean(data.override_auth) && data.override_auth!.auth_type !== 'inherit';
  const effectiveAuth: HttpAuth = hasAuthOverride
    ? {
        ...data.override_auth!,
        token: data.override_auth!.token ? interp(data.override_auth!.token) : data.override_auth!.token,
        username: data.override_auth!.username
          ? interp(data.override_auth!.username)
          : data.override_auth!.username,
        password: data.override_auth!.password
          ? interp(data.override_auth!.password)
          : data.override_auth!.password,
        header_name: data.override_auth!.header_name
          ? interp(data.override_auth!.header_name)
          : data.override_auth!.header_name,
        header_value: data.override_auth!.header_value
          ? interp(data.override_auth!.header_value)
          : data.override_auth!.header_value,
      }
    : (cfg.auth || { auth_type: 'inherit' });

  const execReq: HttpExecutionRequest = {
    url: finalUrl,
    method,
    headers,
    query_params: queryParams,
    body,
    body_type: bodyType as HttpExecutionRequest['body_type'],
    auth: effectiveAuth,
    timeout_ms: data.override_timeout_ms || data.timeout_ms || 30000,
  };

  if (!resolved) {
    return execReq;
  }

  const mergedSettings = mergeFolderSettings(
    collection?.settings,
    folders,
    resolved.endpoint.folder_id
  );
  // If node explicitly overrides auth (including setting auth_type: 'none'), prevent
  // collection/folder auth from overwriting the node's explicit auth choice.
  const effectiveSettings = hasAuthOverride
    ? { ...mergedSettings, auth: undefined }
    : mergedSettings;
  return applyCollectionSettingsToHttp(
    execReq,
    effectiveSettings,
    shouldInterpolate ? buildMergedVariableMap(ctx) : undefined
  );
}

function interpolateAuth(auth: HttpAuth | undefined, ctx: WorkflowExpressionContext): HttpAuth | undefined {
  if (!auth) return auth;
  return {
    ...auth,
    token: auth.token ? interpolateWorkflowTemplate(auth.token, ctx) : auth.token,
    username: auth.username ? interpolateWorkflowTemplate(auth.username, ctx) : auth.username,
    password: auth.password ? interpolateWorkflowTemplate(auth.password, ctx) : auth.password,
    header_name: auth.header_name
      ? interpolateWorkflowTemplate(auth.header_name, ctx)
      : auth.header_name,
    header_value: auth.header_value
      ? interpolateWorkflowTemplate(auth.header_value, ctx)
      : auth.header_value,
  };
}

/**
 * Interpolates all remaining `{{...}}` workflow expressions and variables on an HTTP request
 * AFTER pre-request hook execution so variables generated in `preScript` (e.g. `IDEMPOTENCY_KEY`)
 * are applied cleanly across URL, headers, query params, body, and auth.
 */
export function finalizeWorkflowHttpRequest(
  req: HttpExecutionRequest,
  ctx: WorkflowExpressionContext
): HttpExecutionRequest {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    const key = interpolateWorkflowTemplate(k, ctx);
    if (!key) continue;
    headers[key] = interpolateWorkflowTemplate(String(v ?? ''), ctx);
  }

  const queryParams: [string, string][] = (req.query_params || []).map(([k, v]) => [
    interpolateWorkflowTemplate(k, ctx),
    interpolateWorkflowTemplate(String(v ?? ''), ctx),
  ]);

  let body = req.body;
  if (typeof body === 'string') {
    if (req.body_type === 'multipart') {
      try {
        const parts = JSON.parse(body);
        if (Array.isArray(parts)) {
          body = JSON.stringify(
            parts.map((part) => {
              if (!part || typeof part !== 'object') return part;
              if (part.data) {
                return {
                  ...part,
                  name: part.name ? interpolateWorkflowTemplate(String(part.name), ctx) : part.name,
                  filename: part.filename
                    ? interpolateWorkflowTemplate(String(part.filename), ctx)
                    : part.filename,
                };
              }
              return {
                ...part,
                name: part.name ? interpolateWorkflowTemplate(String(part.name), ctx) : part.name,
                value:
                  part.value !== undefined
                    ? interpolateWorkflowTemplate(String(part.value), ctx)
                    : part.value,
              };
            })
          );
        }
      } catch {
        // leave multipart raw if invalid JSON
      }
    } else if (req.body_type === 'binary') {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === 'object' && parsed.data) {
          body = JSON.stringify({
            ...parsed,
            filename: parsed.filename
              ? interpolateWorkflowTemplate(String(parsed.filename), ctx)
              : parsed.filename,
            content_type: parsed.content_type
              ? interpolateWorkflowTemplate(String(parsed.content_type), ctx)
              : parsed.content_type,
          });
        }
      } catch {
        // leave raw binary payload untouched
      }
    } else {
      body = interpolateWorkflowTemplate(body, ctx);
    }
  }

  // Built-ins ({{$guid}}, …) get their values here, so the step shows the request it sent.
  return freezeBuiltins(
    {
      ...req,
      url: interpolateWorkflowTemplate(req.url || '', ctx),
      method: (req.method || 'GET').toUpperCase(),
      headers,
      query_params: queryParams,
      body,
      auth: interpolateAuth(req.auth, ctx),
    },
    buildMergedVariableMap(ctx)
  );
}

export function buildWorkflowGrpcRequest(
  node: WorkflowNode,
  resolved: EndpointResolutionContext,
  ctx: WorkflowExpressionContext,
  options?: { interpolate?: boolean }
): GrpcExecutionRequest {
  const shouldInterpolate = options?.interpolate !== false;
  const interp = (val: string) =>
    shouldInterpolate ? interpolateWorkflowTemplate(val, ctx) : val;

  const cfg = resolved.endpoint.config || {};
  const data = node.data || {};
  const folders = resolved.folders || [];
  const collection = resolved.collection;
  const mergedVars = buildMergedVariableMap(ctx);

  const inheritedAddr = resolveInheritedGrpcAddress(
    resolved.endpoint,
    folders,
    collection?.settings
  );
  const rawAddress = data.override_server_address?.trim()
    ? data.override_server_address.trim()
    : inheritedAddr.isInherited
    ? inheritedAddr.inheritedAddress || ''
    : cfg.server_address || 'localhost:50051';
  const serverAddress = interp(rawAddress);

  const hasExplicitTls =
    (data.override_use_tls !== undefined && data.override_use_tls !== null) ||
    cfg.use_tls !== undefined;
  const useTls =
    data.override_use_tls !== undefined && data.override_use_tls !== null
      ? Boolean(data.override_use_tls)
      : cfg.use_tls !== undefined
      ? Boolean(cfg.use_tls)
      : shouldInterpolate
      ? shouldAutoDetectTls(serverAddress, mergedVars)
      : undefined;

  // Metadata (merge case-insensitively with disable support, or replace)
  const metadata: Record<string, string> = {};
  if (data.override_metadata_mode !== 'replace') {
    if (Array.isArray(cfg.metadata_list)) {
      for (const row of cfg.metadata_list) {
        if (Array.isArray(row) && String(row[0] || '').trim() && row[3] !== false) {
          metadata[interp(String(row[0]).trim())] = interp(String(row[1] ?? ''));
        }
      }
    } else if (cfg.metadata && typeof cfg.metadata === 'object') {
      const disabled = cfg.metadata_disabled || {};
      for (const [k, v] of Object.entries(cfg.metadata)) {
        if (k.trim() && !disabled[k]) {
          metadata[interp(k.trim())] = interp(String(v ?? ''));
        }
      }
    }
  }
  for (const [k, v, enabled] of data.override_metadata || []) {
    const key = interp(k.trim());
    if (!key) continue;
    deleteKeyCaseInsensitive(metadata, key);
    if (enabled !== false) {
      metadata[key] = interp(v ?? '');
    }
  }

  // Payload
  let payloadObj: any = {};
  const rawPayload =
    data.override_payload !== undefined && data.override_payload.trim() !== ''
      ? data.override_payload
      : cfg.payload;

  if (typeof rawPayload === 'string') {
    const candidate = interp(rawPayload);
    try {
      payloadObj = parseJsonWithComments(candidate);
    } catch {
      payloadObj = shouldInterpolate ? {} : candidate;
    }
  } else if (rawPayload && typeof rawPayload === 'object') {
    payloadObj = shouldInterpolate
      ? interpolateWorkflowJson(rawPayload, ctx)
      : JSON.parse(JSON.stringify(rawPayload));
  }

  const hasAuthOverride =
    Boolean(data.override_auth) && data.override_auth!.auth_type !== 'inherit';
  const effectiveAuth: HttpAuth = hasAuthOverride
    ? {
        ...data.override_auth!,
        token: data.override_auth!.token ? interp(data.override_auth!.token) : data.override_auth!.token,
      }
    : (cfg.auth || { auth_type: 'inherit' });

  const execReq: GrpcExecutionRequest = {
    server_address: serverAddress,
    service: interp(cfg.service || ''),
    method: interp(cfg.method || ''),
    metadata,
    payload: payloadObj,
    timeout_ms:
      data.override_timeout_ms ||
      data.timeout_ms ||
      (cfg.timeout_seconds ? Number(cfg.timeout_seconds) * 1000 : 30000),
    ...(hasExplicitTls || shouldInterpolate ? { use_tls: useTls } : {}),
    auth: effectiveAuth,
  };

  const mergedSettings = mergeFolderSettings(
    collection?.settings,
    folders,
    resolved.endpoint.folder_id
  );
  const effectiveSettings = hasAuthOverride
    ? { ...mergedSettings, auth: undefined }
    : mergedSettings;
  return applyCollectionSettingsToGrpc(
    execReq,
    effectiveSettings,
    shouldInterpolate ? mergedVars : undefined
  );
}

/**
 * Interpolates all remaining `{{...}}` workflow expressions and variables on a gRPC request
 * AFTER pre-request hook execution.
 */
export function finalizeWorkflowGrpcRequest(
  req: GrpcExecutionRequest,
  ctx: WorkflowExpressionContext
): GrpcExecutionRequest {
  const mergedVars = buildMergedVariableMap(ctx);
  const serverAddress = interpolateWorkflowTemplate(req.server_address || '', ctx);

  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.metadata || {})) {
    const key = interpolateWorkflowTemplate(k, ctx);
    if (!key) continue;
    metadata[key] = interpolateWorkflowTemplate(String(v ?? ''), ctx);
  }

  let payload: any = req.payload;
  if (typeof payload === 'string') {
    const interpolated = freezeBuiltins(interpolateWorkflowTemplate(payload, ctx), mergedVars);
    try {
      payload = parseJsonWithComments(interpolated);
    } catch {
      payload = {};
    }
  } else if (payload && typeof payload === 'object') {
    payload = interpolateWorkflowJson(payload, ctx);
  }

  const useTls =
    req.use_tls !== undefined
      ? req.use_tls
      : shouldAutoDetectTls(serverAddress, mergedVars);

  return freezeBuiltins(
    {
      ...req,
      server_address: serverAddress,
      service: interpolateWorkflowTemplate(req.service || '', ctx),
      method: interpolateWorkflowTemplate(req.method || '', ctx),
      metadata,
      payload,
      use_tls: useTls,
      auth: interpolateAuth(req.auth, ctx),
    },
    mergedVars
  );
}

/** A FIX message with its variables and built-ins resolved, as it is sent and logged. */
export function buildWorkflowFixMessage(template: string, ctx: WorkflowExpressionContext): string {
  return freezeBuiltins(interpolateWorkflowTemplate(template, ctx), buildMergedVariableMap(ctx));
}

export function buildWorkflowFixConnectRequest(
  resolved: EndpointResolutionContext,
  ctx: WorkflowExpressionContext,
  node?: WorkflowNode
): FixConnectRequest {
  const normalized = normalizeFixEndpointConfig(resolved.endpoint.config || {});
  const data: Partial<WorkflowNodeData> = node?.data || {};
  const interpolate = (v: string) => interpolateWorkflowTemplate(v, ctx);
  return {
    host: interpolate(data.override_fix_host?.trim() || normalized.host),
    port: interpolate(data.override_fix_port?.trim() || normalized.port),
    begin_string: interpolate(normalized.begin_string),
    sender_comp_id: interpolate(data.override_sender_comp_id?.trim() || normalized.sender_comp_id),
    target_comp_id: interpolate(data.override_target_comp_id?.trim() || normalized.target_comp_id),
    heartbeat_seconds: normalized.heartbeat_seconds,
    username: interpolate(normalized.username),
    password: interpolate(normalized.password),
    reset_seq_num_on_logon: normalized.reset_seq_num_on_logon,
    transport: normalized.transport,
    stunnel: {
      executable: interpolate(normalized.stunnel.executable),
      local_host: interpolate(normalized.stunnel.local_host),
      local_port: interpolate(normalized.stunnel.local_port),
      ca_file: interpolate(normalized.stunnel.ca_file),
      client_cert_file: interpolate(normalized.stunnel.client_cert_file),
      client_key_file: interpolate(normalized.stunnel.client_key_file),
      verify_peer: normalized.stunnel.verify_peer,
    },
  };
}
