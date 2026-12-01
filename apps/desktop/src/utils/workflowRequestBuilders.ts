import type {
  Collection,
  CollectionFolder,
  Endpoint,
  FixConnectRequest,
  GrpcExecutionRequest,
  HttpAuth,
  HttpExecutionRequest,
  WorkflowNode,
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

export function buildWorkflowHttpRequest(
  node: WorkflowNode,
  resolved: EndpointResolutionContext,
  ctx: WorkflowExpressionContext,
  filePayloads: Record<string, ResolvedWorkflowFilePayload>,
  connectedFileIds: string[] = []
): HttpExecutionRequest {
  const cfg = resolved.endpoint.config || {};
  const data = node.data || {};
  const folders = resolved.folders || [];
  const collection = resolved.collection;

  // 1. Resolve URL (node override -> Swagger base URL -> endpoint URL)
  let rawUrl = data.override_url?.trim() || cfg.url || '';
  rawUrl = convertSwaggerPathToApiPath(rawUrl);
  if (!data.override_url?.trim()) {
    const swagger = resolveInheritedSwaggerConfig(resolved.endpoint, folders, collection?.settings);
    if (swagger.isInherited && swagger.baseUrl) {
      rawUrl = buildEffectiveSwaggerEndpointUrl(rawUrl, swagger.baseUrl, cfg.swagger_path);
    }
  }
  const pathVars = Array.isArray(cfg.path_variables) ? cfg.path_variables : [];
  rawUrl = interpolatePathVariables(rawUrl, pathVars);
  const finalUrl = interpolateWorkflowTemplate(rawUrl, ctx);

  // 2. Resolve Headers (endpoint + node overrides)
  const headers: Record<string, string> = {};
  if (Array.isArray(cfg.headers_list)) {
    for (const row of cfg.headers_list) {
      if (Array.isArray(row) && String(row[0] || '').trim() && row[3] !== false) {
        headers[interpolateWorkflowTemplate(String(row[0]).trim(), ctx)] =
          interpolateWorkflowTemplate(String(row[1] ?? ''), ctx);
      }
    }
  } else if (cfg.headers && typeof cfg.headers === 'object') {
    const disabled = cfg.header_disabled || {};
    for (const [k, v] of Object.entries(cfg.headers)) {
      if (k.trim() && !disabled[k]) {
        headers[interpolateWorkflowTemplate(k.trim(), ctx)] = interpolateWorkflowTemplate(
          String(v ?? ''),
          ctx
        );
      }
    }
  }
  for (const [k, v, enabled] of data.override_headers || []) {
    if (k.trim() && enabled !== false) {
      headers[interpolateWorkflowTemplate(k.trim(), ctx)] = interpolateWorkflowTemplate(v ?? '', ctx);
    }
  }

  // 3. Resolve Query Params
  const queryParams: [string, string][] = [];
  const rawQuery = Array.isArray(cfg.query_params) ? cfg.query_params : [];
  for (const row of rawQuery) {
    if (Array.isArray(row) && String(row[0] || '').trim() && row[3] !== false) {
      queryParams.push([
        interpolateWorkflowTemplate(String(row[0]).trim(), ctx),
        interpolateWorkflowTemplate(String(row[1] ?? ''), ctx),
      ]);
    }
  }
  for (const [k, v, enabled] of data.override_query_params || []) {
    if (k.trim() && enabled !== false) {
      queryParams.push([
        interpolateWorkflowTemplate(k.trim(), ctx),
        interpolateWorkflowTemplate(v ?? '', ctx),
      ]);
    }
  }

  // 4. Resolve Body & PostgreSQL-stored workflow file attachments
  const bodyType =
    data.override_body_type && data.override_body_type !== 'inherit'
      ? data.override_body_type
      : (cfg.body_type || 'json');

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
      const fieldName = interpolateWorkflowTemplate(binding.field_name.trim(), ctx);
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
          value: interpolateWorkflowTemplate(binding.text_value, ctx),
          enabled: true,
        });
      }
    }

    // Include remaining endpoint multipart fields not overridden by the workflow node
    for (const part of baseFields) {
      if (part?.enabled === false || !part?.name?.trim()) continue;
      const name = interpolateWorkflowTemplate(String(part.name).trim(), ctx);
      if (overriddenNames.has(name)) continue;
      if (part.data) {
        mergedParts.push({
          name,
          filename: part.filename ? interpolateWorkflowTemplate(String(part.filename), ctx) : undefined,
          content_type: part.content_type,
          data: part.data,
          enabled: true,
        });
      } else {
        mergedParts.push({
          name,
          value: interpolateWorkflowTemplate(String(part.value ?? ''), ctx),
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
    } else if (data.override_body !== undefined && data.override_body !== '') {
      body = data.override_body;
    } else {
      body = cfg.body || '';
    }
  } else {
    const rawBody =
      data.override_body !== undefined && data.override_body !== ''
        ? data.override_body
        : String(cfg.body ?? '');
    const stripped = bodyType === 'json' && rawBody ? stripJsonComments(rawBody) : rawBody;
    body = interpolateWorkflowTemplate(stripped, ctx);
  }

  const rawAuth: HttpAuth = cfg.auth || { auth_type: 'none' };
  const execReq: HttpExecutionRequest = {
    url: finalUrl,
    method: (cfg.method || 'GET').toUpperCase(),
    headers,
    query_params: queryParams,
    body,
    body_type: bodyType as HttpExecutionRequest['body_type'],
    auth: rawAuth,
    timeout_ms: data.timeout_ms || 30000,
  };

  const mergedSettings = mergeFolderSettings(
    collection?.settings,
    folders,
    resolved.endpoint.folder_id
  );
  return applyCollectionSettingsToHttp(execReq, mergedSettings, buildMergedVariableMap(ctx));
}

export function buildWorkflowGrpcRequest(
  node: WorkflowNode,
  resolved: EndpointResolutionContext,
  ctx: WorkflowExpressionContext
): GrpcExecutionRequest {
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
  const rawAddress = inheritedAddr.isInherited
    ? inheritedAddr.inheritedAddress || ''
    : cfg.server_address || 'localhost:50051';
  const serverAddress = interpolateWorkflowTemplate(rawAddress, ctx);

  const useTls =
    cfg.use_tls !== undefined
      ? Boolean(cfg.use_tls)
      : shouldAutoDetectTls(serverAddress, mergedVars);

  // Metadata
  const metadata: Record<string, string> = {};
  if (Array.isArray(cfg.metadata_list)) {
    for (const row of cfg.metadata_list) {
      if (Array.isArray(row) && String(row[0] || '').trim() && row[3] !== false) {
        metadata[interpolateWorkflowTemplate(String(row[0]).trim(), ctx)] =
          interpolateWorkflowTemplate(String(row[1] ?? ''), ctx);
      }
    }
  } else if (cfg.metadata && typeof cfg.metadata === 'object') {
    const disabled = cfg.metadata_disabled || {};
    for (const [k, v] of Object.entries(cfg.metadata)) {
      if (k.trim() && !disabled[k]) {
        metadata[interpolateWorkflowTemplate(k.trim(), ctx)] = interpolateWorkflowTemplate(
          String(v ?? ''),
          ctx
        );
      }
    }
  }
  for (const [k, v, enabled] of data.override_metadata || []) {
    if (k.trim() && enabled !== false) {
      metadata[interpolateWorkflowTemplate(k.trim(), ctx)] = interpolateWorkflowTemplate(
        v ?? '',
        ctx
      );
    }
  }

  // Payload
  let payloadObj: any = {};
  const rawPayload =
    data.override_payload !== undefined && data.override_payload.trim() !== ''
      ? data.override_payload
      : cfg.payload;

  if (typeof rawPayload === 'string') {
    const interpolated = interpolateWorkflowTemplate(rawPayload, ctx);
    try {
      payloadObj = parseJsonWithComments(interpolated);
    } catch {
      payloadObj = {};
    }
  } else if (rawPayload && typeof rawPayload === 'object') {
    payloadObj = interpolateWorkflowJson(rawPayload, ctx);
  }

  const execReq: GrpcExecutionRequest = {
    server_address: serverAddress,
    service: interpolateWorkflowTemplate(cfg.service || '', ctx),
    method: interpolateWorkflowTemplate(cfg.method || '', ctx),
    metadata,
    payload: payloadObj,
    timeout_ms:
      data.timeout_ms ||
      (cfg.timeout_seconds ? Number(cfg.timeout_seconds) * 1000 : 30000),
    use_tls: useTls,
    auth: cfg.auth || { auth_type: 'inherit' },
  };

  const mergedSettings = mergeFolderSettings(
    collection?.settings,
    folders,
    resolved.endpoint.folder_id
  );
  return applyCollectionSettingsToGrpc(execReq, mergedSettings, mergedVars);
}

export function buildWorkflowFixConnectRequest(
  resolved: EndpointResolutionContext,
  ctx: WorkflowExpressionContext
): FixConnectRequest {
  const normalized = normalizeFixEndpointConfig(resolved.endpoint.config || {});
  const interpolate = (v: string) => interpolateWorkflowTemplate(v, ctx);
  return {
    host: interpolate(normalized.host),
    port: interpolate(normalized.port),
    begin_string: interpolate(normalized.begin_string),
    sender_comp_id: interpolate(normalized.sender_comp_id),
    target_comp_id: interpolate(normalized.target_comp_id),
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
