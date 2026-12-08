/**
 * Runs a resolved global-script chain (see `scriptChain.ts`) for one phase of one send.
 *
 * Shared by the HTTP editor, the gRPC editor and the workflow runner so the three never
 * drift apart. Pure apart from executing the scripts themselves; testable without the app.
 *
 * Rules:
 * - Entries run in chain order. Each one receives the request / response and variables
 *   left by the previous one.
 * - Every entry of every phase of one send gets the SAME `pm.context` object
 *   (pass it in `options.context`).
 * - Logs and test names are tagged with their source (`[Collection: X]`, `[Folder: Y]`,
 *   `[Request]`). A chain holding only the request's own script stays untagged, exactly
 *   like the single-script behaviour before global scripts existed.
 * - An entry that throws stops the rest of that phase's chain and the error is returned
 *   tagged with its source. Its request and variable changes up to the throw are kept; a
 *   Before Response entry's partial response rewrite is dropped. Callers do not send after a
 *   Pre Request error (editors and workflows alike).
 */

import {
  createScriptSendContext,
  runAfterHook,
  runBeforeHook,
  runBeforeResponseHook,
  type HookExecutionResult,
  type HookRequestContext,
  type HookResponseContext,
  type HookRunOptions,
  type HookTestResult,
  type ScriptSendContext,
} from './hookRunner.ts';
import type { ScriptChainEntry } from './scriptChain.ts';

export type ScriptChainPhase = 'pre-request' | 'before-response' | 'post-response';

export interface ScriptChainRunResult<TReq> {
  /** Request after the last entry that ran (Pre Request overrides applied). */
  request: TReq;
  /** Full variable map after the last entry that ran. */
  variables: Record<string, string>;
  /** `pm.environment.set` writes of every entry, later entries winning. */
  environmentUpdates: Record<string, string>;
  /** Variables changed directly (`pm.variables.set`, `variables.x = ...`), later entries winning. */
  localUpdates: Record<string, string>;
  /** `pm.workflow.variables.set` writes (only with `{ workflow: true }`). */
  workflowUpdates?: Record<string, string>;
  /** The shared `pm.context` object. */
  context: ScriptSendContext;
  tests: HookTestResult[];
  logs: string[];
  /** First error, tagged with its source; the entries after it did not run. */
  error?: string;
  /** Entry that threw. */
  errorEntry?: ScriptChainEntry;
  /** Ids of the entries that ran, in order (the failing one included). */
  executed: string[];
}

export interface ResponseScriptChainRunResult<TReq, TRes> extends ScriptChainRunResult<TReq> {
  /** Response after the last entry (Before Response rewrites applied). */
  response: TRes;
  /** True when any entry changed the body or the headers / metadata. */
  responseModified: boolean;
}

const SOURCE_TITLES: Record<ScriptChainEntry['sourceType'], string> = {
  collection: 'Collection',
  folder: 'Folder',
  request: 'Request',
};

/** `Collection: Payments`, `Folder: Orders`, or `Request` for the request's own script. */
export function scriptSourceLabel(entry: Pick<ScriptChainEntry, 'sourceType' | 'sourceName'>): string {
  if (entry.sourceType === 'request') return SOURCE_TITLES.request;
  return `${SOURCE_TITLES[entry.sourceType]}: ${entry.sourceName}`;
}

/** Whether a chain's output is tagged: any chain except one holding only the request's own script. */
export function shouldTagChain(chain: readonly ScriptChainEntry[]): boolean {
  return chain.some((entry) => entry.sourceType !== 'request');
}

/** `[Collection: X] text` (or `text` when `tag` is false). */
export function tagScriptText(entry: Pick<ScriptChainEntry, 'sourceType' | 'sourceName'>, text: string, tag = true): string {
  return tag ? `[${scriptSourceLabel(entry)}] ${text}` : text;
}

interface ChainInput<TReq, TRes> {
  request: TReq;
  response?: TRes;
}

async function runEntry<TReq extends HookRequestContext, TRes extends HookResponseContext>(
  phase: ScriptChainPhase,
  code: string,
  request: TReq,
  response: TRes | undefined,
  variables: Record<string, string>,
  options: HookRunOptions
): Promise<HookExecutionResult<TReq> & { response?: TRes; responseModified?: boolean }> {
  if (phase === 'pre-request') return runBeforeHook(code, request, variables, options);
  if (phase === 'before-response') {
    return runBeforeResponseHook(code, request, response as TRes, variables, options);
  }
  return runAfterHook(code, request, response as TRes, variables, options);
}

/**
 * Runs every entry of `chain` for `phase`. `input.response` is required for the response
 * phases. The inputs are never mutated.
 */
export async function runScriptChain<TReq extends HookRequestContext, TRes extends HookResponseContext>(
  phase: ScriptChainPhase,
  chain: readonly ScriptChainEntry[],
  input: ChainInput<TReq, TRes>,
  variables: Record<string, string>,
  options: HookRunOptions = {}
): Promise<ResponseScriptChainRunResult<TReq, TRes>> {
  const context = options.context ?? createScriptSendContext();
  const runOptions: HookRunOptions = { ...options, context };
  const tag = shouldTagChain(chain);

  let request = input.request;
  let response = input.response as TRes;
  let vars = { ...variables };
  let responseModified = false;
  const environmentUpdates: Record<string, string> = {};
  const localUpdates: Record<string, string> = {};
  const workflowUpdates: Record<string, string> | undefined = options.workflow ? {} : undefined;
  const tests: HookTestResult[] = [];
  const logs: string[] = [];
  const executed: string[] = [];
  let error: string | undefined;
  let errorEntry: ScriptChainEntry | undefined;

  for (const entry of chain) {
    if (!entry.code || !entry.code.trim()) continue;
    executed.push(entry.id);
    const result = await runEntry(phase, entry.code, request, response, vars, runOptions);

    request = result.request;
    vars = result.variables;
    // A Before Response entry that throws never hands on its partial rewrite: the response
    // stays as the previous entry left it (a failed decrypt / redaction is not half applied).
    if (phase === 'before-response' && result.response !== undefined && !result.error) {
      response = result.response;
      responseModified = responseModified || !!result.responseModified;
    }
    Object.assign(environmentUpdates, result.environmentUpdates || {});
    Object.assign(localUpdates, result.localUpdates || {});
    if (workflowUpdates && result.workflowUpdates) Object.assign(workflowUpdates, result.workflowUpdates);
    for (const line of result.logs) logs.push(tagScriptText(entry, line, tag));
    for (const t of result.tests) tests.push({ ...t, name: tagScriptText(entry, t.name, tag) });

    if (result.error) {
      error = tagScriptText(entry, result.error, tag);
      errorEntry = entry;
      break;
    }
  }

  return {
    request,
    response,
    responseModified,
    variables: vars,
    environmentUpdates,
    localUpdates,
    ...(workflowUpdates ? { workflowUpdates } : {}),
    context,
    tests,
    logs,
    executed,
    ...(error ? { error, errorEntry } : {}),
  };
}

/** Pre Request chain: the returned `request` is the one to send. */
export async function runPreRequestChain<TReq extends HookRequestContext>(
  chain: readonly ScriptChainEntry[],
  request: TReq,
  variables: Record<string, string>,
  options?: HookRunOptions
): Promise<ScriptChainRunResult<TReq>> {
  const { response: _r, responseModified: _m, ...rest } = await runScriptChain<TReq, HookResponseContext>(
    'pre-request',
    chain,
    { request },
    variables,
    options
  );
  return rest;
}

/** Before Response chain: the returned `response` is what the viewer and After Response see. */
export function runBeforeResponseChain<TReq extends HookRequestContext, TRes extends HookResponseContext>(
  chain: readonly ScriptChainEntry[],
  request: TReq,
  response: TRes,
  variables: Record<string, string>,
  options?: HookRunOptions
): Promise<ResponseScriptChainRunResult<TReq, TRes>> {
  return runScriptChain('before-response', chain, { request, response }, variables, options);
}

/** After Response chain: `pm.response` is read-only. */
export async function runPostResponseChain<TReq extends HookRequestContext, TRes extends HookResponseContext>(
  chain: readonly ScriptChainEntry[],
  request: TReq,
  response: TRes,
  variables: Record<string, string>,
  options?: HookRunOptions
): Promise<ScriptChainRunResult<TReq>> {
  const { response: _r, responseModified: _m, ...rest } = await runScriptChain(
    'post-response',
    chain,
    { request, response },
    variables,
    options
  );
  return rest;
}

/** Error shown in the response panel when a Pre Request chain entry throws (nothing is sent). */
export function preRequestBlockedMessage(error: string): string {
  return `${error} (the request was not sent)`;
}

export interface ScriptScope<TCollection, TFolder> {
  collection: TCollection | undefined;
  folders: TFolder[];
}

/**
 * Loads the collection and its folders before the chains of a send are resolved, so
 * inherited scripts (e.g. a collection-level encryption script) are never skipped because a
 * query had not finished. A failed load throws instead of silently running without them.
 * The loaders should return cached data when there is some (e.g. `ensureQueryData`).
 */
export async function loadScriptScope<TCollection, TFolder>(
  collectionId: string | null | undefined,
  loaders: { collection: () => Promise<TCollection>; folders: () => Promise<TFolder[]> }
): Promise<ScriptScope<TCollection, TFolder>> {
  if (!collectionId) return { collection: undefined, folders: [] };
  try {
    const [collection, folders] = await Promise.all([loaders.collection(), loaders.folders()]);
    return { collection, folders: Array.isArray(folders) ? folders : [] };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not load the collection and folder scripts for this request (${reason}); nothing was sent`);
  }
}

/**
 * Keys a chain wrote to the environment and, in a later entry, changed again directly
 * (`pm.variables.set`): the environment keeps the persisted write, but the value the rest of
 * the send sees is the later one, i.e. the chain's final value.
 */
export function effectiveLocalOverrides(
  environmentUpdates: Record<string, string> | undefined,
  localUpdates: Record<string, string> | undefined,
  finalVariables: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!environmentUpdates || !localUpdates) return out;
  for (const key of Object.keys(localUpdates)) {
    if (!Object.prototype.hasOwnProperty.call(environmentUpdates, key)) continue;
    const final = finalVariables[key];
    if (final !== undefined && final !== environmentUpdates[key]) out[key] = final;
  }
  return out;
}
