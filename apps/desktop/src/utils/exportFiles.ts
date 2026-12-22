/**
 * Export of a collection, a folder or an environment to a file. What goes into the file, and
 * what is left out, is decided in Rust (packages/app-logic/src/transfer); this file loads the
 * saved data from the server.
 */
import type { Collection, CollectionFolder, Endpoint, SavedResponse, VariableResponse } from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';
import { isSwaggerFolder } from './folderTree.ts';
import type { ImportWarning } from './importFiles.ts';
import { effectiveHttpUrl, httpDraftFromConfig } from './requestPipeline.ts';

export type ExportTarget =
  | { kind: 'collection'; id: string; name: string; folderId?: string }
  | { kind: 'environment'; id: string; name: string };

export type ExportFormat = 'api-lab' | 'postman';

export interface ExportOptions {
  format: ExportFormat;
  includeSecrets: boolean;
  appVersion: string;
}

export interface ExportedFile {
  text: string;
  file_name: string;
  warnings: ImportWarning[];
  requests: number;
  variables: number;
}

/** The saved data to export, as Rust reads it. */
export interface ExportSource {
  kind: ExportTarget['kind'];
  json: string;
  folderId?: string;
}

export type ExportFetcher = <T>(path: string) => Promise<T>;

/** Saved responses are loaded one request at a time, this many together. */
const PARALLEL_LOADS = 8;

/** Loads what is saved on the server. Unsaved changes in open tabs are not part of it. */
export async function loadExportSource(
  target: ExportTarget,
  withResponses: boolean,
  get: ExportFetcher
): Promise<ExportSource> {
  if (target.kind === 'environment') {
    const variables = await get<VariableResponse[]>(`/environments/${target.id}/variables`);
    return {
      kind: 'environment',
      json: JSON.stringify({
        name: target.name,
        // Only whether there is a Local value goes further, never the value.
        variables: variables.map((v) => ({
          key: v.key,
          value: v.value,
          is_sensitive: v.is_sensitive,
          has_local: v.local_value != null,
        })),
      }),
    };
  }
  const [collection, folders, endpoints] = await Promise.all([
    get<Collection>(`/collections/${target.id}`),
    get<CollectionFolder[]>(`/collections/${target.id}/folders`),
    get<Endpoint[]>(`/collections/${target.id}/endpoints`),
  ]);
  const responses = withResponses ? await loadResponses(endpoints, get) : new Map<string, SavedResponse>();
  const hasSwagger = folders.some((folder) => isSwaggerFolder(folder, collection.settings));
  return {
    kind: 'collection',
    folderId: target.folderId,
    json: JSON.stringify({
      ...collection,
      folders,
      endpoints: endpoints.map((endpoint) => ({
        ...endpoint,
        // The same rule as when sending; a Postman file has no folder base URL.
        effective_url:
          hasSwagger && endpoint.protocol === 'http'
            ? effectiveHttpUrl(httpDraftFromConfig(endpoint.config).url, endpoint, folders, collection.settings)
            : undefined,
        saved_response: responses.get(endpoint.id),
      })),
    }),
  };
}

async function loadResponses(endpoints: Endpoint[], get: ExportFetcher): Promise<Map<string, SavedResponse>> {
  const found = new Map<string, SavedResponse>();
  let next = 0;
  const worker = async () => {
    while (next < endpoints.length) {
      const { id } = endpoints[next++];
      const response = await get<SavedResponse | null>(`/endpoints/${id}/saved-response`);
      if (response) found.set(id, response);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_LOADS }, worker));
  return found;
}

export function exportFile(source: ExportSource, options: ExportOptions): ExportedFile {
  const json = JSON.stringify({
    format: options.format,
    include_secrets: options.includeSecrets,
    folder_id: source.folderId,
    app_version: options.appVersion,
  });
  return unwrapAppLogic<ExportedFile>(
    source.kind === 'environment'
      ? appLogic.transferExportEnvironment(source.json, json)
      : appLogic.transferExportCollection(source.json, json)
  );
}
