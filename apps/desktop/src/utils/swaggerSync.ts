/**
 * Reconciles and synchronizes local Swagger Folders and endpoints with fresh Swagger specifications.
 * The planning is implemented in Rust (packages/app-logic/src/sync, where the tests live);
 * this module maps its index-based results back to the caller's objects and runs the plan
 * against the workspace API.
 */

import type { CollectionFolder, Endpoint } from '@api-lab/api-types';
import type { ParsedSwaggerSpec, ParsedSwaggerService, ParsedHttpEndpoint } from './swaggerParser.ts';
import type { PayloadFieldDiff } from './grpcReflectionSync.ts';
import { getDescendantFolderIds } from './folderTree.ts';
import { appLogic, unwrapAppLogic } from './appLogic.ts';

export interface SwaggerEndpointDiffSummary {
  methodChange?: { old: string; new: string };
  urlChange?: { old: string; new: string };
  nameChange?: { old: string; new: string };
  summaryChange?: { old: string; new: string };
  queryParamsDiff?: { added: string[]; removed: string[] };
  headersDiff?: { added: string[]; removed: string[] };
  bodyDiff?: PayloadFieldDiff;
  oldBody?: any;
  newBody?: any;
  /** Endpoint is relocated to another service folder (tag changed or old folder removed). */
  folderChange?: { old: string; new: string };
}

export interface SwaggerEndpointUpdateItem {
  endpoint: Endpoint;
  oldEndpoint?: Endpoint;
  newName?: string;
  newConfig: Record<string, any>;
  diffSummary?: SwaggerEndpointDiffSummary;
  /** How the existing endpoint was matched to the spec operation. */
  matchedBy?: SwaggerMatchReason;
  /** Move the endpoint into this existing service folder. */
  targetFolderId?: string;
  /** Move the endpoint into the service folder created for this service during the sync. */
  targetServiceName?: string;
  /** Duplicate endpoints folded into this one (they are deleted). */
  mergedDuplicates?: { endpointId: string; endpointName: string }[];
  /** User data keys adopted from duplicates (auth, scripts, examples...). */
  mergedKeys?: string[];
}

export interface SwaggerEndpointCreateItem {
  folderId: string;
  serviceName: string;
  endpoint: ParsedHttpEndpoint;
  payload?: any;
  headers?: Record<string, string>;
}

export type SyncRemovalReason = 'stale' | 'duplicate';

export interface SwaggerEndpointDeleteItem {
  endpointId: string;
  endpointName: string;
  /** 'stale': operation no longer in the spec. 'duplicate': same method + path as a kept endpoint. */
  reason?: SyncRemovalReason;
  method?: string;
  path?: string;
  duplicateOfId?: string;
  duplicateOfName?: string;
}

export interface SwaggerSyncPlan {
  servicesToDelete: { folderId: string; serviceName: string; reason?: SyncRemovalReason }[];
  servicesToCreate: ParsedSwaggerService[];
  endpointsToCreate: SwaggerEndpointCreateItem[];
  endpointsToDelete: SwaggerEndpointDeleteItem[];
  endpointsToUpdate: SwaggerEndpointUpdateItem[];
}

/**
 * Reconciles an existing JSON payload with a fresh schema-generated payload: keeps values
 * the user edited, adds new schema keys and prunes removed ones.
 */
export function reconcileHttpPayload(current: any, fresh: any): { updatedPayload: any; changed: boolean } {
  return unwrapAppLogic(
    appLogic.syncReconcilePayload(JSON.stringify(current ?? null), JSON.stringify(fresh ?? null))
  );
}

export type SwaggerMatchReason = 'operationId' | 'path' | 'name' | 'similarity';

export interface SwaggerEndpointMatch {
  existing: Endpoint;
  fresh: ParsedHttpEndpoint;
  matchedBy: SwaggerMatchReason;
  /** Other existing endpoints that are duplicates of the same operation. */
  duplicates: Endpoint[];
}

export interface SwaggerMatchResult {
  matches: SwaggerEndpointMatch[];
  unmatchedExisting: Endpoint[];
  unmatchedFresh: ParsedHttpEndpoint[];
}

interface IndexMatchResult {
  matches: { existing: number; fresh: number; matchedBy: SwaggerMatchReason; duplicates: number[] }[];
  unmatchedExisting: number[];
  unmatchedFresh: number[];
}

/**
 * Matches existing endpoints to fresh spec operations one-to-one, in tiers: canonical
 * method + route, unique operationId, method + path alias, unique name, path template,
 * then unambiguous route similarity. Several candidates for one operation: the most
 * customized (then newest) wins and the others are reported as its duplicates.
 */
export function matchSwaggerEndpoints(
  existingEndpoints: Endpoint[],
  freshEndpoints: ParsedHttpEndpoint[]
): SwaggerMatchResult {
  const result = unwrapAppLogic<IndexMatchResult>(
    appLogic.syncMatchSwagger(JSON.stringify(existingEndpoints), JSON.stringify(freshEndpoints))
  );
  return {
    matches: result.matches.map((m) => ({
      existing: existingEndpoints[m.existing],
      fresh: freshEndpoints[m.fresh],
      matchedBy: m.matchedBy,
      duplicates: m.duplicates.map((i) => existingEndpoints[i]),
    })),
    unmatchedExisting: result.unmatchedExisting.map((i) => existingEndpoints[i]),
    unmatchedFresh: result.unmatchedFresh.map((i) => freshEndpoints[i]),
  };
}

interface IndexSyncPlan {
  servicesToDelete: SwaggerSyncPlan['servicesToDelete'];
  servicesToCreate: { name: string; endpoints: number[] }[];
  endpointsToCreate: { folderId: string; serviceName: string; endpoint: number; payload?: any }[];
  endpointsToDelete: SwaggerEndpointDeleteItem[];
  endpointsToUpdate: (Omit<SwaggerEndpointUpdateItem, 'endpoint' | 'oldEndpoint'> & { endpoint: number })[];
}

/**
 * Plans the Swagger reconciliation between existing folders/endpoints and the freshly parsed Swagger spec.
 *
 * Matching runs across the whole Swagger root subtree (not per service folder), so endpoints
 * that moved between tags, live in user subfolders, or changed path upstream are updated in
 * place instead of being deleted and recreated. A dedupe pass guarantees that no two endpoints
 * in the subtree end up with the same method + normalized path.
 */
export function planSwaggerSync(
  rootFolderId: string,
  existingFolders: CollectionFolder[],
  existingEndpoints: Endpoint[],
  freshSpec: ParsedSwaggerSpec
): SwaggerSyncPlan {
  const request = { rootFolderId, folders: existingFolders, endpoints: existingEndpoints, spec: freshSpec };
  const plan = unwrapAppLogic<IndexSyncPlan>(appLogic.syncPlanSwagger(JSON.stringify(request)));
  const fresh = freshSpec.services.flatMap((s) => s.endpoints);
  return {
    servicesToDelete: plan.servicesToDelete,
    servicesToCreate: plan.servicesToCreate.map((s) => ({ name: s.name, endpoints: s.endpoints.map((i) => fresh[i]) })),
    endpointsToCreate: plan.endpointsToCreate.map((c) => ({
      folderId: c.folderId,
      serviceName: c.serviceName,
      endpoint: fresh[c.endpoint],
      payload: c.payload,
      headers: fresh[c.endpoint].headers,
    })),
    endpointsToDelete: plan.endpointsToDelete,
    endpointsToUpdate: plan.endpointsToUpdate.map((u) => {
      const endpoint = existingEndpoints[u.endpoint];
      return { ...u, endpoint, oldEndpoint: endpoint };
    }),
  };
}

export interface SwaggerSyncProgressInfo {
  message: string;
  percent: number;
  current?: number;
  total?: number;
}

export interface SwaggerSyncAbortSignal {
  aborted: boolean;
}

export interface SyncApiCaller {
  post: (path: string, body: any) => Promise<any>;
  patch: (path: string, body: any) => Promise<any>;
  delete: (path: string) => Promise<any>;
}

function buildCreateConfig(ep: ParsedHttpEndpoint): Record<string, any> {
  const config: Record<string, any> = {
    method: ep.method,
    url: ep.fullUrl,
    swagger_path: ep.routePath ?? ep.path,
    summary: ep.summary,
    query_params: ep.queryParams,
    path_variables: ep.pathVariables,
    headers: ep.headers,
    header_descriptions: ep.headerDescriptions,
    body_type: ep.bodyType,
    body: ep.body,
    specification: ep.specification,
  };
  if (ep.operationId) config.operation_id = ep.operationId;
  return config;
}

/**
 * The warning for a sync that kept folders (see `keptServiceFolderIds`), or null when it kept
 * none: those folders still hold an endpoint the sync meant to move out of them.
 */
export function swaggerKeptFoldersWarning(
  keptFolderIds: readonly string[],
  folders: ReadonlyArray<{ id: string; name: string }>
): string | null {
  return unwrapAppLogic<string | null>(
    appLogic.syncKeptFoldersWarning(JSON.stringify(keptFolderIds), JSON.stringify(folders))
  );
}

/** Executes the planned Swagger sync actions against the workspace API. */
export async function executeSwaggerSync(
  collectionId: string,
  rootFolderId: string,
  plan: SwaggerSyncPlan,
  api: SyncApiCaller,
  onProgress?: (info: SwaggerSyncProgressInfo | string) => void,
  signal?: SwaggerSyncAbortSignal,
  /** The collection's folders before the sync, so a kept folder also covers its subfolders. */
  folders?: CollectionFolder[]
): Promise<{
  deletedEndpointsCount: number;
  deletedServicesCount: number;
  createdServicesCount: number;
  createdEndpointsCount: number;
  updatedEndpointsCount: number;
  updatedEndpoints: Endpoint[];
  /** Folders not deleted because an endpoint the plan keeps could not be moved out of them. */
  keptServiceFolderIds: string[];
}> {
  if (signal?.aborted) {
    return {
      deletedEndpointsCount: 0,
      deletedServicesCount: 0,
      createdServicesCount: 0,
      createdEndpointsCount: 0,
      updatedEndpointsCount: 0,
      updatedEndpoints: [],
      keptServiceFolderIds: [],
    };
  }

  let deletedEndpointsCount = 0;
  let deletedServicesCount = 0;
  let createdServicesCount = 0;
  let createdEndpointsCount = 0;
  let updatedEndpointsCount = 0;
  const updatedEndpoints: Endpoint[] = [];

  const endpointsToCreate: Array<{
    name: string;
    protocol: 'http';
    folder_id: string;
    config: any;
  }> = [];
  const createdFolderByService = new Map<string, string>();

  // Order matters: create folders/endpoints and move matched endpoints first, delete last,
  // so a folder deletion (which cascades) never takes a moved endpoint with it.

  // 1. Create new service folders and collect their endpoints
  for (const s of plan.servicesToCreate) {
    if (signal?.aborted) break;
    try {
      const createdFolder = await api.post(`/collections/${collectionId}/folders`, {
        name: s.name,
        parent_folder_id: rootFolderId,
      });
      createdServicesCount++;
      if (createdFolder?.id) createdFolderByService.set(s.name, createdFolder.id);

      for (const ep of s.endpoints) {
        endpointsToCreate.push({
          name: ep.name,
          protocol: 'http',
          folder_id: createdFolder.id,
          config: buildCreateConfig(ep),
        });
      }
    } catch {
      // ignore
    }
  }

  // 2. Collect new endpoints in existing folders
  for (const c of plan.endpointsToCreate) {
    if (signal?.aborted) break;
    endpointsToCreate.push({
      name: c.endpoint.name,
      protocol: 'http',
      folder_id: c.folderId,
      config: buildCreateConfig(c.endpoint),
    });
  }

  const total =
    plan.servicesToDelete.length +
    plan.endpointsToDelete.length +
    endpointsToCreate.length +
    plan.endpointsToUpdate.length;
  let done = 0;

  // 3. Batch create endpoints in chunks of 50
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
      createdEndpointsCount += chunk.length;
      done += chunk.length;
    } catch {
      batchSuccess = false;
    }

    if (!batchSuccess) {
      for (const ep of chunk) {
        if (signal?.aborted) break;
        try {
          await api.post(`/collections/${collectionId}/endpoints`, ep);
          createdEndpointsCount++;
          done++;
        } catch {
          // ignore
        }
      }
    }

    const percent = 40 + Math.round((done / Math.max(total, 1)) * 55);
    onProgress?.({
      message: `Creating endpoints: ${createdEndpointsCount}/${endpointsToCreate.length}...`,
      percent: Math.min(percent, 95),
      current: done,
      total,
    });
  }

  // 4. Update (and relocate) existing endpoints. A move that fails leaves the endpoint in its
  // old folder: deleting that folder later would delete the endpoint with it.
  const unmovedFrom = new Set<string>();
  for (const u of plan.endpointsToUpdate) {
    if (signal?.aborted) break;
    let moving = false;
    try {
      const patchBody: Record<string, any> = {
        config: u.newConfig,
      };
      if (u.newName) {
        patchBody.name = u.newName;
      }
      const targetFolderId =
        u.targetFolderId || (u.targetServiceName ? createdFolderByService.get(u.targetServiceName) : undefined);
      if (targetFolderId && targetFolderId !== u.endpoint.folder_id) {
        patchBody.folder_id = targetFolderId;
        moving = true;
      } else if (!targetFolderId && u.targetServiceName && u.endpoint.folder_id) {
        // Its destination folder could not be created: the endpoint stays where it is, and that
        // folder must stay too (the config update below still applies).
        unmovedFrom.add(u.endpoint.folder_id);
      }
      const updated = await api.patch(`/endpoints/${u.endpoint.id}`, patchBody);
      if (updated && typeof updated === 'object' && updated.id) {
        updatedEndpoints.push(updated as Endpoint);
      }
      updatedEndpointsCount++;
      done++;

      const percent = 40 + Math.round((done / Math.max(total, 1)) * 55);
      onProgress?.({
        message: `Updating endpoints: ${updatedEndpointsCount}/${plan.endpointsToUpdate.length}...`,
        percent: Math.min(percent, 95),
        current: done,
        total,
      });
    } catch {
      if (moving && u.endpoint.folder_id) unmovedFrom.add(u.endpoint.folder_id);
    }
  }

  // 5. Delete stale and duplicate endpoints
  for (const d of plan.endpointsToDelete) {
    if (signal?.aborted) break;
    try {
      await api.delete(`/endpoints/${d.endpointId}`);
      deletedEndpointsCount++;
      done++;
    } catch {
      // ignore
    }
  }

  // 6. Delete removed (or duplicate) service folders, except those still holding an endpoint
  // the plan keeps (in the folder itself or one of its subfolders).
  const keptServiceFolderIds: string[] = [];
  const holdsUnmoved = (folderId: string) => {
    if (unmovedFrom.size === 0) return false;
    if (unmovedFrom.has(folderId)) return true;
    if (!folders) return false;
    const inside = getDescendantFolderIds(folders, folderId);
    return [...unmovedFrom].some((id) => inside.has(id));
  };
  for (const s of plan.servicesToDelete) {
    if (signal?.aborted) break;
    if (holdsUnmoved(s.folderId)) {
      keptServiceFolderIds.push(s.folderId);
      continue;
    }
    try {
      await api.delete(`/folders/${s.folderId}`);
      deletedServicesCount++;
      done++;
    } catch {
      // ignore
    }
  }

  if (!signal?.aborted) {
    onProgress?.({ message: 'Finalizing collection settings...', percent: 100 });
  }

  return {
    deletedEndpointsCount,
    deletedServicesCount,
    createdServicesCount,
    createdEndpointsCount,
    updatedEndpointsCount,
    updatedEndpoints,
    keptServiceFolderIds,
  };
}
