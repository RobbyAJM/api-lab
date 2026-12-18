/**
 * Reconciles a gRPC folder tree with the services a server exposes through reflection.
 * The planning is implemented in Rust (packages/app-logic/src/sync/grpc.rs, where the tests
 * live); this module maps its index-based results back to the caller's objects and runs the
 * plan against the workspace API.
 */

import type {
  CollectionFolder,
  Endpoint,
  GrpcServiceSummary,
} from '@api-lab/api-types';
import { splitServiceName } from './grpcReflectionGenerator.ts';
import { appLogic, unwrapAppLogic } from './appLogic.ts';

/**
 * Resolves the dot-separated path of a folder relative to rootFolderId.
 * E.g. root (NuTrade) -> nutrade -> Client -> ClientAccountAPI
 * Returns: "nutrade.Client.ClientAccountAPI"
 */
export function getFolderDotPath(
  folderId: string,
  rootFolderId: string,
  foldersById: Map<string, CollectionFolder>
): string {
  return unwrapAppLogic<string>(
    appLogic.syncFolderDotPath(String(folderId), String(rootFolderId), JSON.stringify([...foldersById.values()]))
  );
}

/**
 * Finds the folder representing a specific gRPC service within a root folder's hierarchy.
 * Matches case-sensitively by folder dot-path or by endpoint config service.
 */
export function findServiceFolder(
  serviceName: string,
  rootFolderId: string,
  folders: CollectionFolder[],
  endpoints: Endpoint[]
): CollectionFolder | undefined {
  const index = unwrapAppLogic<number>(
    appLogic.syncFindServiceFolder(String(serviceName), String(rootFolderId), JSON.stringify(folders), JSON.stringify(endpoints))
  );
  return index < 0 ? undefined : folders[index];
}

/**
 * Reconciles an existing payload with a fresh sample payload derived from reflection:
 * 1. Retains existing values for fields that still exist in fresh schema.
 * 2. Removes fields that no longer exist in the fresh schema.
 * 3. Appends new fields from the fresh schema with generated matching values.
 */
export function reconcilePayload(
  existingPayload: any,
  freshSamplePayload: any,
  options?: {
    knownMapFields?: Set<string>;
  }
): { updatedPayload: any; changed: boolean } {
  return unwrapAppLogic(
    appLogic.syncReconcileGrpcPayload(
      JSON.stringify(existingPayload ?? null),
      JSON.stringify(freshSamplePayload ?? null),
      JSON.stringify([...(options?.knownMapFields ?? [])])
    )
  );
}

export interface PayloadFieldDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/**
 * Computes dot-notated field paths for added, removed, and changed keys between payloads.
 */
export function computePayloadFieldDiff(oldPayload: any, newPayload: any): PayloadFieldDiff {
  return unwrapAppLogic<PayloadFieldDiff>(
    appLogic.syncPayloadFieldDiff(JSON.stringify(oldPayload ?? null), JSON.stringify(newPayload ?? null))
  );
}

export interface MethodUpdateItem {
  endpoint: Endpoint;
  newPayload: any;
  newStreamType: string;
  newServerAddress?: string;
  oldPayload?: any;
  oldStreamType?: string;
  oldServerAddress?: string;
  diff?: PayloadFieldDiff;
  /** User data (auth, scripts...) adopted from removed duplicates, merged into the config on apply. */
  configOverrides?: Record<string, any>;
  mergedDuplicates?: { endpointId: string; methodName: string }[];
}

export interface MethodDeleteItem {
  endpointId: string;
  methodName: string;
  /** 'stale': method no longer exposed by reflection. 'duplicate': same service/method as a kept endpoint. */
  reason?: 'stale' | 'duplicate';
  duplicateOfId?: string;
}

/** Identity of a gRPC method endpoint inside its service: the configured RPC method, else the name. */
export function getGrpcMethodIdentity(ep: Endpoint): string {
  return String(ep.config?.method || ep.name || '').trim();
}

export interface SyncPlan {
  servicesToDelete: { folderId: string; serviceName: string }[];
  servicesToCreate: GrpcServiceSummary[];
  methodsToCreate: {
    folderId: string;
    serviceName: string;
    methodName: string;
    streamType: string;
    payload?: any;
  }[];
  methodsToDelete: MethodDeleteItem[];
  methodsToUpdate: MethodUpdateItem[];
}

type IndexSyncPlan = Omit<SyncPlan, 'servicesToCreate' | 'methodsToUpdate'> & {
  servicesToCreate: number[];
  methodsToUpdate: (Omit<MethodUpdateItem, 'endpoint'> & { endpoint: number })[];
};

/**
 * Plans the reflection reconciliation between existing local folders/endpoints
 * and the freshly queried gRPC reflection services.
 * Handles nested folder hierarchies matching dot-separated service names case-sensitively.
 */
export function planReflectionSync(
  rootFolderId: string,
  existingFolders: CollectionFolder[],
  existingEndpoints: Endpoint[],
  freshServices: GrpcServiceSummary[],
  freshPayloads: Record<string, any> = {}, // key format: "{service}/{method}"
  targetServerAddress?: string
): SyncPlan {
  const request = {
    rootFolderId,
    folders: existingFolders,
    endpoints: existingEndpoints,
    services: freshServices,
    freshPayloads,
    targetServerAddress: targetServerAddress ?? null,
  };
  const plan = unwrapAppLogic<IndexSyncPlan>(appLogic.syncPlanReflection(JSON.stringify(request)));
  return {
    ...plan,
    servicesToCreate: plan.servicesToCreate.map((i) => freshServices[i]),
    methodsToUpdate: plan.methodsToUpdate.map((u) => ({ ...u, endpoint: existingEndpoints[u.endpoint] })),
  };
}

export interface SyncApiCaller {
  post: (path: string, body: any) => Promise<any>;
  patch: (path: string, body: any) => Promise<any>;
  delete: (path: string) => Promise<any>;
}

export interface SyncExecutionResult {
  servicesDeleted: number;
  servicesCreated: number;
  methodsDeleted: number;
  methodsCreated: number;
  methodsUpdated: number;
}

export interface SyncProgressInfo {
  message: string;
  percent: number;
  current?: number;
  total?: number;
}

export interface SyncAbortSignal {
  aborted: boolean;
}

/**
 * Ensures that the nested folder hierarchy for segments exists under rootFolderId.
 * Reuses existing folders where names match case-sensitively.
 * Returns the ID of the leaf folder.
 */
export async function ensureFolderPath(
  collectionId: string,
  rootFolderId: string,
  segments: string[],
  foldersList: CollectionFolder[],
  api: SyncApiCaller
): Promise<string> {
  let currentParentId = rootFolderId;

  for (const seg of segments) {
    let match = foldersList.find(
      (f) => f.parent_folder_id === currentParentId && f.name === seg
    );

    if (match) {
      currentParentId = match.id;
    } else {
      const created = await api.post(`/collections/${collectionId}/folders`, {
        name: seg,
        parent_folder_id: currentParentId,
      });
      const newFolder: CollectionFolder = {
        id: created.id,
        collection_id: collectionId,
        parent_folder_id: currentParentId,
        name: seg,
        sort_order: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      foldersList.push(newFolder);
      currentParentId = newFolder.id;
    }
  }

  return currentParentId;
}

/**
 * Executes the planned reflection sync actions against the workspace API.
 * Preserves nested folder structure for new services and prunes empty intermediate folders.
 */
export async function executeReflectionSync(
  collectionId: string,
  rootFolderId: string,
  serverAddress: string,
  plan: SyncPlan,
  freshPayloads: Record<string, any>,
  api: SyncApiCaller,
  existingFolders: CollectionFolder[] = [],
  onProgress?: (info: SyncProgressInfo | string) => void,
  signal?: SyncAbortSignal,
  /** The collection's endpoints before the sync: a parent folder that holds any is not pruned. */
  existingEndpoints: Endpoint[] = []
): Promise<SyncExecutionResult> {
  if (signal?.aborted) {
    return {
      servicesDeleted: 0,
      servicesCreated: 0,
      methodsDeleted: 0,
      methodsCreated: 0,
      methodsUpdated: 0,
    };
  }

  let servicesDeleted = 0;
  let servicesCreated = 0;
  let methodsDeleted = 0;
  let methodsCreated = 0;
  let methodsUpdated = 0;

  const localFolders = [...existingFolders];

  // 1. Delete removed services (cascades to their endpoints)
  const deletedFolderIds = new Set<string>();
  // Endpoints the plan keeps, by folder: deleting their folder would delete them too.
  const plannedEndpointDeletes = new Set(plan.methodsToDelete.map((m) => m.endpointId));
  const holdsKeptEndpoints = (folderId: string) =>
    existingEndpoints.some((e) => e.folder_id === folderId && !plannedEndpointDeletes.has(e.id));
  for (const s of plan.servicesToDelete) {
    if (signal?.aborted) break;
    await api.delete(`/folders/${s.folderId}`);
    deletedFolderIds.add(s.folderId);
    servicesDeleted++;

    // Prune empty intermediate ancestor folders up to rootFolderId
    let curr = localFolders.find((f) => f.id === s.folderId);
    while (curr && curr.parent_folder_id && curr.parent_folder_id !== rootFolderId) {
      const parentId = curr.parent_folder_id;
      const hasOtherChildren = localFolders.some(
        (f) => f.parent_folder_id === parentId && !deletedFolderIds.has(f.id)
      );
      if (!hasOtherChildren && !holdsKeptEndpoints(parentId)) {
        await api.delete(`/folders/${parentId}`);
        deletedFolderIds.add(parentId);
        curr = localFolders.find((f) => f.id === parentId);
      } else {
        break;
      }
    }
  }

  // 2. Delete removed methods in existing services
  for (const m of plan.methodsToDelete) {
    if (signal?.aborted) break;
    try {
      await api.delete(`/endpoints/${m.endpointId}`);
      methodsDeleted++;
    } catch {
      // Already removed (e.g. cascaded with a deleted service folder)
    }
  }

  const endpointsToCreate: Array<{
    name: string;
    protocol: 'grpc';
    folder_id: string;
    config: any;
  }> = [];

  // 3. Create new service folders and collect their method endpoints
  for (const s of plan.servicesToCreate) {
    if (signal?.aborted) break;
    const segments = splitServiceName(s.name);
    const leafFolderId = await ensureFolderPath(
      collectionId,
      rootFolderId,
      segments,
      localFolders,
      api
    );
    servicesCreated++;

    for (const m of s.methods) {
      const payload = freshPayloads[`${s.name}/${m.name}`] || {};
      endpointsToCreate.push({
        name: m.name,
        protocol: 'grpc',
        folder_id: leafFolderId,
        config: {
          server_address: serverAddress,
          service: s.name,
          method: m.name,
          stream_type: m.stream_type || 'unary',
          metadata: {},
          payload,
          auth: { auth_type: 'inherit' },
        },
      });
    }
  }

  // 4. Collect new methods in existing services
  for (const m of plan.methodsToCreate) {
    if (signal?.aborted) break;
    const payload = freshPayloads[`${m.serviceName}/${m.methodName}`] || {};
    endpointsToCreate.push({
      name: m.methodName,
      protocol: 'grpc',
      folder_id: m.folderId,
      config: {
        server_address: serverAddress,
        service: m.serviceName,
        method: m.methodName,
        stream_type: m.streamType || 'unary',
        metadata: {},
        payload,
        auth: { auth_type: 'inherit' },
      },
    });
  }

  const total =
    plan.servicesToDelete.length +
    plan.methodsToDelete.length +
    endpointsToCreate.length +
    plan.methodsToUpdate.length;
  let done = servicesDeleted + methodsDeleted;

  // 5. Batch create endpoints in chunks of 50
  const CHUNK_SIZE = 50;
  for (let i = 0; i < endpointsToCreate.length; i += CHUNK_SIZE) {
    if (signal?.aborted) break;
    const chunk = endpointsToCreate.slice(i, i + CHUNK_SIZE);

    let batchSuccess = false;
    try {
      await api.post(`/collections/${collectionId}/endpoints/batch`, {
        endpoints: chunk,
      });
      batchSuccess = true;
      methodsCreated += chunk.length;
      done += chunk.length;
    } catch {
      batchSuccess = false;
    }

    if (!batchSuccess) {
      for (const ep of chunk) {
        if (signal?.aborted) break;
        await api.post(`/collections/${collectionId}/endpoints`, ep);
        methodsCreated++;
        done++;
      }
    }

    const percent = 40 + Math.round((done / Math.max(total, 1)) * 55);
    onProgress?.({
      message: `Creating endpoints: ${methodsCreated}/${endpointsToCreate.length}...`,
      percent: Math.min(percent, 95),
      current: done,
      total,
    });
  }

  // 6. Update changed method payloads & stream types & server_address
  for (const u of plan.methodsToUpdate) {
    if (signal?.aborted) break;
    const updatedConfig: Record<string, any> = {
      ...u.endpoint.config,
      ...(u.configOverrides || {}),
      stream_type: u.newStreamType,
      payload: u.newPayload,
    };
    const effectiveAddr =
      u.newServerAddress ||
      (serverAddress && serverAddress.trim() ? serverAddress.trim() : undefined);
    if (effectiveAddr) {
      updatedConfig.server_address = effectiveAddr;
    }
    await api.patch(`/endpoints/${u.endpoint.id}`, {
      version: u.endpoint.version,
      config: updatedConfig,
    });
    methodsUpdated++;
    done++;

    const percent = 40 + Math.round((done / Math.max(total, 1)) * 55);
    onProgress?.({
      message: `Updating endpoints: ${methodsUpdated}/${plan.methodsToUpdate.length}...`,
      percent: Math.min(percent, 95),
      current: done,
      total,
    });
  }

  if (!signal?.aborted) {
    onProgress?.({ message: 'Finalizing collection settings...', percent: 100 });
  }

  return {
    servicesDeleted,
    servicesCreated,
    methodsDeleted,
    methodsCreated,
    methodsUpdated,
  };
}
