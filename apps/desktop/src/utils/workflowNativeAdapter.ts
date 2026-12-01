import type {
  Collection,
  CollectionFolder,
  Endpoint,
  WorkflowFileMeta,
} from '@api-lab/api-types';
import { apiRequest, getApiBaseUrl, getAuthToken } from '../api/client';
import {
  cancelNativeGrpcStream,
  connectNativeFixSession,
  disconnectNativeFixSession,
  executeNativeGrpc,
  executeNativeGrpcStream,
  executeNativeHttp,
  sendNativeFixSessionMessage,
} from '../api/native';
import type { WorkflowExecutorAdapter } from './workflowRunner';
import type { ResolvedWorkflowFilePayload } from './workflowRequestBuilders';

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Uploads a workflow file (<= 512 KB) to PostgreSQL BYTEA storage via multipart/form-data.
 */
export async function uploadWorkflowFileBlob(
  workflowId: string,
  file: File
): Promise<WorkflowFileMeta> {
  const token = getAuthToken();
  const formData = new FormData();
  formData.append('file', file, file.name);

  const headers = new Headers();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(`${getApiBaseUrl()}/workflows/${workflowId}/files`, {
    method: 'POST',
    headers,
    body: formData,
  });

  if (!response.ok) {
    let errMsg = `Upload failed: ${response.status} ${response.statusText}`;
    try {
      const errJson = await response.json();
      if (errJson.error) errMsg = errJson.error;
    } catch {
      // ignore
    }
    throw new Error(errMsg);
  }

  return response.json();
}

/**
 * Downloads a workflow file's raw bytes from PostgreSQL BYTEA storage and Base64-encodes it.
 */
export async function fetchWorkflowFileBlob(
  workflowId: string,
  fileMeta: WorkflowFileMeta
): Promise<ResolvedWorkflowFilePayload> {
  const token = getAuthToken();
  const headers = new Headers();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(
    `${getApiBaseUrl()}/workflows/${workflowId}/files/${fileMeta.id}/content`,
    {
      method: 'GET',
      headers,
    }
  );

  if (!response.ok) {
    throw new Error(`Failed to fetch workflow file "${fileMeta.name}": ${response.status}`);
  }

  const buf = await response.arrayBuffer();
  return {
    id: fileMeta.id,
    name: fileMeta.name,
    content_type: fileMeta.content_type || 'application/octet-stream',
    base64: uint8ArrayToBase64(new Uint8Array(buf)),
  };
}

/**
 * Creates a production WorkflowExecutorAdapter backed by Tauri native HTTP/gRPC/FIX runners
 * and the workspace API client.
 */
export function createNativeWorkflowAdapter(params: {
  workflowId: string;
  workspaceEndpoints: Endpoint[];
  workflowFiles: WorkflowFileMeta[];
  collections: Collection[];
  getFoldersForCollection: (collectionId: string) => Promise<CollectionFolder[]>;
}): WorkflowExecutorAdapter {
  const endpointById = new Map<string, Endpoint>(
    params.workspaceEndpoints.map((ep) => [ep.id, ep])
  );
  const collectionById = new Map<string, Collection>(
    params.collections.map((c) => [c.id, c])
  );
  const fileById = new Map<string, WorkflowFileMeta>(
    params.workflowFiles.map((f) => [f.id, f])
  );
  const foldersCache = new Map<string, CollectionFolder[]>();
  const fetchedEndpointIds = new Set<string>();

  return {
    async resolveEndpoint(endpointId) {
      let endpoint = endpointById.get(endpointId);
      // Fetch fresh endpoint config once per workflow run so recently saved
      // pre/post scripts, headers, or body edits take effect immediately.
      if (!fetchedEndpointIds.has(endpointId)) {
        fetchedEndpointIds.add(endpointId);
        try {
          const fresh = await apiRequest<Endpoint>(`/endpoints/${endpointId}`);
          if (fresh) {
            endpoint = fresh;
            endpointById.set(endpointId, fresh);
          }
        } catch {
          // Fall back to cached workspace endpoint if offline or request fails
        }
      }
      if (!endpoint) {
        return null;
      }

      let collection = collectionById.get(endpoint.collection_id);
      if (!collection && endpoint.collection_id) {
        try {
          collection = await apiRequest<Collection>(`/collections/${endpoint.collection_id}`);
          collectionById.set(endpoint.collection_id, collection);
        } catch {
          // ignore
        }
      }

      let folders = foldersCache.get(endpoint.collection_id);
      if (!folders && endpoint.collection_id) {
        try {
          folders = await params.getFoldersForCollection(endpoint.collection_id);
          foldersCache.set(endpoint.collection_id, folders);
        } catch {
          folders = [];
        }
      }

      return {
        endpoint,
        collection,
        folders: folders || [],
      };
    },

    async fetchWorkflowFile(fileId) {
      let meta = fileById.get(fileId);
      if (!meta) {
        const files = await apiRequest<WorkflowFileMeta[]>(
          `/workflows/${params.workflowId}/files`
        );
        for (const f of files) fileById.set(f.id, f);
        meta = fileById.get(fileId);
      }
      if (!meta) {
        throw new Error(`Stored workflow file "${fileId}" was not found.`);
      }
      return fetchWorkflowFileBlob(params.workflowId, meta);
    },

    executeHttp: (req, variables) => executeNativeHttp(req, variables),
    executeGrpcUnary: (req, variables) => executeNativeGrpc(req, variables),
    startGrpcStream: (req, variables, streamId, onMessage) =>
      executeNativeGrpcStream(req, variables, streamId, onMessage),
    cancelGrpcStream: (streamId) => cancelNativeGrpcStream(streamId),
    connectFixSession: (req, variables, sessionId, onEvent) =>
      connectNativeFixSession(req, variables, sessionId, onEvent),
    sendFixMessage: (sessionId, message, variables) =>
      sendNativeFixSessionMessage(sessionId, message, variables),
    disconnectFixSession: (sessionId) => disconnectNativeFixSession(sessionId),
  };
}
