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
 * - An entry that throws stops the rest of that phase's chain. Its changes up to the throw
 *   are kept and the error is returned tagged with its source; what the caller does next
 *   (send anyway, fail the node) is up to the caller.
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
    if (phase === 'before-response' && result.response !== undefined) {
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
