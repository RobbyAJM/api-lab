/**
 * Import of collections and environments from other tools. Reading the files, choosing what to
 * send and hiding secrets are in Rust (packages/app-logic/src/transfer); this file reads the
 * browser's `File`s and keeps the state of the dialog's checkboxes.
 */
import { appLogic, unwrapAppLogic } from './appLogic.ts';

/** A larger file is refused before parsing. */
export const MAX_IMPORT_FILE_BYTES = 25 * 1024 * 1024;

export interface SourceFile {
  name: string;
  text: string;
}

export interface FileSummary {
  name: string;
  /** e.g. `Postman v2.1`; null when the file cannot be read. */
  format: string | null;
  requests: number;
  variables: number;
  error: string | null;
}

/** Positions of an item in the import, or in what was sent. */
export interface ImportPlace {
  collection?: number;
  /** A folder's key. */
  folder?: number;
  endpoint?: number;
  environment?: number;
}

export type ImportSeverity = 'lost' | 'manual' | 'info';

export interface ImportWarning extends ImportPlace {
  code: string;
  severity: ImportSeverity;
  path: string[];
  detail: string;
}

export interface CollectionOutline {
  name: string;
  requests: number;
  /** Requests in no folder. */
  loose_requests: number;
  folders: { key: number; name: string; requests: number }[];
}

export interface ImportOutline {
  collections: CollectionOutline[];
  environments: { name: string; variables: number; secrets: number }[];
  literal_secrets: number;
}

export interface ReadImport {
  files: FileSummary[];
  outline: ImportOutline;
  warnings: ImportWarning[];
  /** Opaque: goes back to {@link prepareImport}. */
  bundle: unknown;
}

export interface ImportOptions {
  shareSecrets: boolean;
  protectSecrets: boolean;
}

export interface PreparedImport {
  /** Body of `POST /workspaces/{id}/import`. */
  body: unknown;
  places: (ImportPlace | null)[];
  moved: string[];
  marked: string[];
}

export interface ImportResponse {
  collections: { id: string; name: string; endpoint_ids: string[] }[];
  environments: { id: string; name: string }[];
  counts: {
    collections: number;
    folders: number;
    endpoints: number;
    examples: number;
    environments: number;
    variables: number;
  };
}

/** Reads the picked files. Those that are too large come back as summaries with an error. */
export async function readPickedFiles(
  files: readonly Pick<File, 'name' | 'size' | 'text'>[]
): Promise<{ sources: SourceFile[]; refused: FileSummary[] }> {
  const sources: SourceFile[] = [];
  const refused: FileSummary[] = [];
  const refuse = (name: string, error: string) =>
    refused.push({ name, format: null, requests: 0, variables: 0, error });
  for (const file of files) {
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      refuse(file.name, 'The file is larger than 25 MB.');
      continue;
    }
    try {
      sources.push({ name: file.name, text: await file.text() });
    } catch {
      refuse(file.name, 'The file could not be opened.');
    }
  }
  return { sources, refused };
}

export function readImport(sources: SourceFile[]): ReadImport {
  return unwrapAppLogic<ReadImport>(appLogic.transferRead(JSON.stringify(sources)));
}

export function prepareImport(read: ReadImport, selected: ReadonlySet<string>, options: ImportOptions): PreparedImport {
  const choice = {
    ...importChoice(read.outline, selected),
    share_secrets: options.shareSecrets,
    protect_secrets: options.protectSecrets,
  };
  return unwrapAppLogic<PreparedImport>(
    appLogic.transferPrepare(JSON.stringify(read.bundle), JSON.stringify(choice), JSON.stringify(read.warnings))
  );
}

export function importReport(title: string, warnings: ImportWarning[]): string {
  return unwrapAppLogic<string>(appLogic.transferReport(title, JSON.stringify(warnings)));
}

export const environmentId = (index: number): string => `e${index}`;
export const folderId = (collection: number, key: number): string => `c${collection}/${key}`;
const looseId = (collection: number): string => `c${collection}/loose`;

/**
 * What can be ticked in a collection: its top-level folders and the requests in none. A
 * collection is ticked when they all are.
 */
export function collectionLeaves(collection: CollectionOutline, index: number): { id: string; requests: number }[] {
  const leaves = collection.folders.map((f) => ({ id: folderId(index, f.key), requests: f.requests }));
  if (collection.loose_requests > 0 || leaves.length === 0) {
    leaves.push({ id: looseId(index), requests: collection.loose_requests });
  }
  return leaves;
}

export function selectEverything(outline: ImportOutline): Set<string> {
  return new Set([
    ...outline.collections.flatMap((c, i) => collectionLeaves(c, i).map((leaf) => leaf.id)),
    ...outline.environments.map((_, i) => environmentId(i)),
  ]);
}

/** Ticks all of `ids`, or unticks them when all are ticked. */
export function toggleSelection(selected: ReadonlySet<string>, ids: string[]): Set<string> {
  const next = new Set(selected);
  const all = ids.every((id) => next.has(id));
  for (const id of ids) {
    if (all) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function selectedCounts(outline: ImportOutline, selected: ReadonlySet<string>) {
  const leaves = outline.collections.flatMap((c, i) => collectionLeaves(c, i));
  return {
    requests: leaves.reduce((sum, leaf) => sum + (selected.has(leaf.id) ? leaf.requests : 0), 0),
    environments: outline.environments.filter((_, i) => selected.has(environmentId(i))).length,
    isEmpty: selected.size === 0,
  };
}

function importChoice(outline: ImportOutline, selected: ReadonlySet<string>) {
  const isSelected = (id: string) => selected.has(id);
  return {
    collections: outline.collections.flatMap((collection, index) =>
      collectionLeaves(collection, index).some((leaf) => isSelected(leaf.id))
        ? [
            {
              index,
              without_folders: collection.folders.map((f) => f.key).filter((key) => !isSelected(folderId(index, key))),
              without_loose: !isSelected(looseId(index)),
            },
          ]
        : []
    ),
    environments: outline.environments.map((_, i) => i).filter((i) => isSelected(environmentId(i))),
  };
}

export interface ImportedWarning extends ImportWarning {
  /** The created request the warning is about. */
  endpointId?: string;
}

/** The warnings about what was imported, with the ids the server gave. */
export function importedWarnings(
  warnings: ImportWarning[],
  places: (ImportPlace | null)[],
  response: ImportResponse
): ImportedWarning[] {
  return warnings.flatMap((warning, i) => {
    const place = places[i];
    if (!place) return [];
    const endpointId =
      place.collection === undefined || place.endpoint === undefined
        ? undefined
        : response.collections[place.collection]?.endpoint_ids[place.endpoint];
    return [{ ...warning, endpointId }];
  });
}

/** Why the server did not import. A server without the route answers 404. */
export function importErrorMessage(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 404) return 'Update your API Lab server to import. This server is too old.';
  if (status === 413) return 'The import is larger than 32 MB. Import fewer collections at a time.';
  return error instanceof Error && error.message ? error.message : 'The import failed. Nothing was created.';
}
