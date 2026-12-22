/**
 * MCP tools for long-lived connections (Phase 5 of docs/plans/mcp-server.md): gRPC streams and
 * FIX sessions, driven by polling.
 *
 * - gRPC streams run through `runRequestPipeline` like a send from the gRPC editor: pre-request
 *   scripts, inherited settings and auth, then (when the stream closes) post-response scripts and
 *   the environment sync. As in the editor, streams have no Before Response phase. Messages are
 *   kept in a ring buffer per stream and read with a cursor.
 * - FIX sessions go through `fixSessionManager`, keyed by endpoint like the FIX tab, so a session
 *   started here shows in the tab (and the other way round). Reads come from the same transcript.
 *
 * Results mask the values of sensitive environment variables and FIX credential fields.
 */

import type {
  Collection,
  CollectionFolder,
  Endpoint,
  FixConnectRequest,
  FixMessageEvent,
  GrpcExecutionRequest,
  GrpcExecutionResponse,
  VariableResponse,
} from '@api-lab/api-types';
import { guardedEnvSyncApi, syncEnvironmentVariables, type EnvSyncApi } from './envSync.ts';
import {
  formatFixRaw,
  normalizeFixEndpointConfig,
  toFixConnectRequest,
  validateFixDraft,
  type FixSessionRuntimeState,
} from './fixSession.ts';
import { environmentFromVariables, maskSecrets, redactHeaders, secretValues, shapeTests, type LoadedEnvironment } from './mcpExecTools.ts';
import { REDACTED } from './mcpRedact.ts';
import { defineTool, type McpToolDefinition } from './mcpTools.ts';
import {
  buildGrpcExecutionRequest,
  effectiveGrpcTarget,
  grpcDraftFromConfig,
  grpcProtocol,
  requestScriptsFromConfig,
  runRequestPipeline,
} from './requestPipeline.ts';
import { freezeBuiltins, substituteDeep } from './template.ts';

// ------------------------------------------------------------------------------ ring buffer

export interface BufferedEvent<T> {
  seq: number;
  item: T;
}

/**
 * Append-only buffer that keeps the newest `limit` items. Readers pass the last `seq` they saw
 * (`cursor`, 0 at first) and get what came after, plus how many were dropped in between.
 */
export class EventBuffer<T> {
  private items: BufferedEvent<T>[] = [];
  private next = 1;
  private waiters = new Set<() => void>();
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(item: T): number {
    const seq = this.next++;
    this.items.push({ seq, item });
    if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit);
    for (const wake of this.waiters) wake();
    this.waiters.clear();
    return seq;
  }

  get lastSeq(): number {
    return this.next - 1;
  }

  read(cursor: number, max: number): { events: BufferedEvent<T>[]; cursor: number; dropped: number; more: boolean } {
    const after = this.items.filter((e) => e.seq > cursor);
    const first = after[0]?.seq ?? this.next;
    const dropped = Math.max(0, first - cursor - 1);
    const events = after.slice(0, Math.max(0, max));
    return {
      events,
      cursor: events.length ? events[events.length - 1].seq : Math.max(cursor, first - 1),
      dropped,
      more: after.length > events.length,
    };
  }

  /** Resolves when something newer than `cursor` arrives, or after `ms`. */
  waitAfter(cursor: number, ms: number): Promise<void> {
    if (this.lastSeq > cursor || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  /** Wakes every waiter (e.g. the stream closed). */
  wake(): void {
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }
}

// ---------------------------------------------------------------------------------- shaping

const FIX_SECRET_TAGS = new Set(['554', '925']);

/** A FIX message with credential fields (554/925 and native `sensitive_fields`) masked. */
export function shapeFixMessage(m: FixMessageEvent) {
  const secretIndexes = new Set((m.sensitive_fields ?? []).map((f) => f.field_index));
  const secretTags = new Set([...FIX_SECRET_TAGS, ...(m.sensitive_fields ?? []).map((f) => f.tag)]);
  const fields = m.fields.map(([tag, value], i) => [tag, secretIndexes.has(i) || FIX_SECRET_TAGS.has(tag) ? REDACTED : value]);
  const raw = formatFixRaw(m.raw)
    .split('|')
    .map((part) => {
      const eq = part.indexOf('=');
      return eq > 0 && secretTags.has(part.slice(0, eq)) ? `${part.slice(0, eq)}=${REDACTED}` : part;
    })
    .join('|');
  return {
    direction: m.direction,
    message_type: m.message_type,
    ...(m.sequence_number !== undefined ? { seq_num: m.sequence_number } : {}),
    admin: m.is_admin,
    at: m.timestamp,
    raw,
    fields,
  };
}

/**
 * New transcript messages since `cursor` (a message id), oldest first. The transcript keeps
 * the newest message first and drops old ones; a cursor that fell off reports `gap: true`.
 */
export function fixMessagesAfter<T extends { id: string }>(
  newestFirst: readonly T[],
  cursor: string | null | undefined
): { messages: T[]; gap: boolean } {
  if (!cursor) return { messages: [...newestFirst].reverse(), gap: false };
  const index = newestFirst.findIndex((m) => m.id === cursor);
  if (index === -1) return { messages: [...newestFirst].reverse(), gap: newestFirst.length > 0 };
  return { messages: newestFirst.slice(0, index).reverse(), gap: false };
}

/**
 * Up to `limit` messages to return (admin ones skipped unless asked), and the id of the last
 * message examined, so the next read resumes after skipped heartbeats too.
 */
export function pageFixMessages<T extends { id: string; is_admin: boolean }>(
  oldestFirst: readonly T[],
  limit: number,
  includeAdmin: boolean
): { messages: T[]; lastSeen: string | null; more: boolean } {
  const messages: T[] = [];
  let examined = 0;
  for (const m of oldestFirst) {
    if (messages.length >= limit) break;
    examined++;
    if (includeAdmin || !m.is_admin) messages.push(m);
  }
  const rest = oldestFirst.slice(examined);
  return {
    messages,
    lastSeen: examined > 0 ? oldestFirst[examined - 1].id : null,
    more: rest.some((m) => includeAdmin || !m.is_admin),
  };
}

/** `35=D|55=AAPL|…` from a message type and fields, for agents that do not write raw FIX. */
export function buildFixRaw(msgType: string, fields: Record<string, string | number> | Array<[string, string | number]>): string {
  const pairs = Array.isArray(fields) ? fields : Object.entries(fields);
  for (const [tag] of pairs) {
    if (!/^\d+$/.test(String(tag))) throw new Error(`FIX tag "${tag}" must be numeric.`);
    if (String(tag) === '35') throw new Error('Pass the message type as msg_type, not as tag 35.');
  }
  return [`35=${msgType}`, ...pairs.map(([tag, value]) => `${tag}=${value}`)].join('|');
}

// ------------------------------------------------------------------------------------- deps

export interface FixSessionsPort {
  start: (endpointId: string, request: FixConnectRequest, variables: Record<string, string>) => void;
  send: (endpointId: string, raw: string, variables: Record<string, string>) => Promise<void>;
  disconnect: (endpointId: string) => Promise<boolean>;
  /** A native session is tracked (connecting, logged on, or logging out). */
  isActive: (endpointId: string) => boolean;
  state: (endpointId: string) => FixSessionRuntimeState | undefined;
  /** Endpoints with a FIX session in this app. */
  endpointIds: () => string[];
}

export interface SessionToolDeps {
  get: <T>(path: string) => Promise<T>;
  envApi: EnvSyncApi;
  isSignedIn: () => boolean;
  getActiveEnvironmentId: () => string | null;
  startGrpcStream: (
    req: GrpcExecutionRequest,
    variables: Record<string, string>,
    streamId: string,
    onMessage: (msg: unknown) => void
  ) => Promise<GrpcExecutionResponse>;
  sendGrpcStreamMessage: (streamId: string, payload: unknown) => Promise<boolean>;
  /** Half-closes the request side of a client/bidi stream. */
  finishGrpcStreamInput: (streamId: string) => Promise<boolean>;
  cancelGrpcStream: (streamId: string) => Promise<boolean>;
  /** The signed-in account; streams belong to the account that started them. */
  currentUserId: () => string | null;
  /** Registers a callback for sign-in/sign-out and account switches. */
  onIdentityChange?: (listener: () => void) => void;
  /** A stream the user runs in a gRPC tab, if any. */
  uiStream: () => { streamId: string; endpointId: string } | null;
  fix: FixSessionsPort;
  onEnvironmentChanged: (environmentId: string) => void;
  sleep?: (ms: number) => Promise<void>;
  newStreamId?: () => string;
  /** Overrides STREAM_STARTUP_WAIT_MS (tests). */
  startupWaitMs?: number;
}

export const STREAM_BUFFER_LIMIT = 1000;
/** Native `status_message` of a stream ended by a cancel (packages/grpc-client). */
export const STREAM_CANCELLED_MESSAGE = 'Stream cancelled';
export const MAX_WAIT_MS = 50_000;
export const DEFAULT_STREAM_TIMEOUT_MS = 60_000;
const MAX_STREAM_TIMEOUT_MS = 3_600_000;
const MAX_KEPT_STREAMS = 20;
const DEFAULT_READ_MAX = 100;
/** How long grpc_stream_start waits for the first reply (or an early close) before returning. */
export const STREAM_STARTUP_WAIT_MS = 1_500;

const enc = encodeURIComponent;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const clampWait = (ms: number | undefined) => Math.min(Math.max(0, Math.floor(ms ?? 0)), MAX_WAIT_MS);

type StreamEvent =
  | { type: 'sent'; at: string; message: unknown }
  | { type: 'received'; at: string; message: unknown }
  | { type: 'closed'; at: string; status_code: number; status_message: string; error?: string };

interface StreamSession {
  id: string;
  userId: string | null;
  /** The request side was half-closed: no more sends. */
  inputClosed: boolean;
  cancelRequested: boolean;
  /** Ended by an account change: nothing more is written for it. */
  retired?: boolean;
  /**
   * The variables the stream was sent with (after pre-request scripts). Post-response scripts
   * may replace them in `variables`, but logs and messages can still quote these values.
   */
  sentVariables?: Record<string, string>;
  timedOut: boolean;
  endpoint: { id: string; name: string; service: string; method: string };
  startedAt: string;
  env: LoadedEnvironment;
  variables: Record<string, string>;
  buffer: EventBuffer<StreamEvent>;
  open: boolean;
  done: Promise<void>;
  final?: Record<string, unknown>;
}

// ------------------------------------------------------------------------------------ tools

export function createSessionTools(deps: SessionToolDeps): McpToolDefinition[] {
  const sleep = deps.sleep ?? defaultSleep;
  const newStreamId = deps.newStreamId ?? (() => `mcp-stream-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  const streams = new Map<string, StreamSession>();

  const requireSignIn = () => {
    if (!deps.isSignedIn()) throw new Error('Not signed in. Sign in to API Lab, then retry.');
  };
  const loadEnvironment = async (explicit: string | null | undefined): Promise<LoadedEnvironment> => {
    const id = explicit === null ? null : explicit || deps.getActiveEnvironmentId();
    if (!id) return environmentFromVariables(null, []);
    return environmentFromVariables(id, await deps.get<VariableResponse[]>(`/environments/${enc(id)}/variables`));
  };
  const loadEndpoint = async (id: string, protocol: 'grpc' | 'fix') => {
    requireSignIn();
    const ep = await deps.get<Endpoint>(`/endpoints/${enc(id)}`);
    if (ep.protocol !== protocol) throw new Error(`${ep.name} is a ${ep.protocol} endpoint, not ${protocol}.`);
    return ep;
  };
  const masked = <T,>(value: T, env: LoadedEnvironment, ...more: Record<string, string>[]) =>
    maskSecrets(value, secretValues(env.maskedKeys, env.variables, ...more));
  /** Every variable map whose secrets a stream's output may quote. */
  const streamMaps = (s: StreamSession) => [s.variables, s.sentVariables ?? {}];
  const stream = (id: string) => {
    const s = streams.get(id);
    // Streams started by another account (before a sign-out or switch) are not visible.
    if (!s || s.userId !== deps.currentUserId()) throw new Error(`Unknown stream ${id}. Streams are listed by list_active_sessions.`);
    return s;
  };
  const mine = () => [...streams.values()].filter((s) => s.userId === deps.currentUserId());
  /** Ends every stream of the previous account: its results stay out of reach of the next one. */
  const retireStreams = () => {
    for (const s of streams.values()) {
      // Its environment sync, if still to come, is skipped too.
      s.retired = true;
      if (s.open) {
        s.cancelRequested = true;
        void deps.cancelGrpcStream(s.id).catch(() => false);
      }
    }
    streams.clear();
  };
  // Counts sign-ins, sign-outs and switches: an account that left and came back (A → B → A)
  // during a call still invalidates it, which comparing user ids alone would miss.
  let identityGen = 0;
  deps.onIdentityChange?.(() => {
    identityGen++;
    retireStreams();
  });
  /** The calling account, captured before a handler's first await; `same()` is false after any change. */
  const callerIdentity = () => {
    const userId = deps.currentUserId();
    const gen = identityGen;
    return { userId, same: () => gen === identityGen && deps.currentUserId() === userId };
  };
  const forget = () => {
    if (streams.size <= MAX_KEPT_STREAMS) return;
    for (const [id, s] of streams) {
      if (streams.size <= MAX_KEPT_STREAMS) break;
      if (!s.open) streams.delete(id);
    }
  };
  const streamState = (s: StreamSession) => ({
    stream_id: s.id,
    endpoint: s.endpoint,
    open: s.open,
    ...(s.open && s.inputClosed ? { input_closed: true } : {}),
    started_at: s.startedAt,
    events: s.buffer.lastSeq,
    ...(s.final ? { result: s.final } : {}),
  });

  const fixState = (endpointId: string) => {
    const st = deps.fix.state(endpointId);
    return {
      endpoint_id: endpointId,
      status: st?.status ?? 'disconnected',
      ...(st?.detail ? { detail: st.detail } : {}),
      ...(st?.error ? { error: st.error } : {}),
      ...(st?.connectedAt ? { connected_at: st.connectedAt } : {}),
      active: deps.fix.isActive(endpointId),
    };
  };
  /** Polls the FIX transcript until `done(state)` or the wait runs out. */
  const waitFix = async (endpointId: string, waitMs: number, done: (st: FixSessionRuntimeState | undefined) => boolean) => {
    const until = Date.now() + waitMs;
    while (!done(deps.fix.state(endpointId)) && Date.now() < until) await sleep(100);
  };

  const streamIdProp = { type: 'string', description: 'From grpc_stream_start.' };
  const waitProp = { type: 'number', description: `Wait up to this long for something new (ms, max ${MAX_WAIT_MS}). Default 0.` };

  return [
    // ----------------------------------------------------------------------- gRPC streams
    defineTool<{
      endpoint_id: string;
      payload?: unknown;
      metadata?: Record<string, string>;
      environment_id?: string | null;
      run_scripts?: boolean;
      sync_environment?: boolean;
      timeout_ms?: number;
    }>({
      name: 'grpc_stream_start',
      title: 'Start gRPC stream',
      description:
        'Open a server, client or bidirectional stream for a saved gRPC endpoint, with its scripts, inherited settings and auth like the gRPC editor. ' +
        'Returns a stream_id: read messages with grpc_stream_read, send more with grpc_stream_send, close with grpc_stream_cancel.',
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string' },
          payload: { description: 'First request message (JSON object or string). Default: the saved payload.' },
          metadata: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra metadata for this stream.' },
          environment_id: { type: ['string', 'null'], description: 'Defaults to the active environment; null for none.' },
          run_scripts: { type: 'boolean', description: 'Default true.' },
          sync_environment: { type: 'boolean', description: 'Default true: write script variable changes to the environment when the stream ends.' },
          timeout_ms: { type: 'number', description: `Cancel the stream after this long (default ${DEFAULT_STREAM_TIMEOUT_MS}, max ${MAX_STREAM_TIMEOUT_MS}).` },
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      handler: async (args) => {
        // The account that asked: nothing is sent for it once another one signs in.
        const { userId, same } = callerIdentity();
        const sameAccount = () => {
          if (!same()) throw new Error('The signed-in account changed; the stream was not started.');
        };
        const ep = await loadEndpoint(args.endpoint_id, 'grpc');
        const [env, collection, folders] = await Promise.all([
          loadEnvironment(args.environment_id),
          deps.get<Collection>(`/collections/${enc(ep.collection_id)}`),
          deps.get<CollectionFolder[]>(`/collections/${enc(ep.collection_id)}/folders`),
        ]);
        sameAccount();
        const config = { ...(ep.config ?? {}) } as Record<string, any>;
        if (args.payload !== undefined) config.payload = args.payload;
        const draft = grpcDraftFromConfig(config);
        if (!draft.service || !draft.method) throw new Error(`${ep.name} has no service/method selected.`);
        const target = effectiveGrpcTarget(draft, ep, folders, collection.settings, env.variables);
        const timeout = Math.min(Math.max(1000, Math.floor(args.timeout_ms ?? DEFAULT_STREAM_TIMEOUT_MS)), MAX_STREAM_TIMEOUT_MS);
        const built = buildGrpcExecutionRequest(draft, target, timeout);
        if (!built.ok) throw new Error(built.error);
        const request = args.metadata ? { ...built.request, metadata: { ...built.request.metadata, ...args.metadata } } : built.request;

        const id = newStreamId();
        const session: StreamSession = {
          id,
          userId,
          inputClosed: false,
          cancelRequested: false,
          timedOut: false,
          endpoint: { id: ep.id, name: ep.name, service: draft.service, method: draft.method },
          startedAt: new Date().toISOString(),
          env,
          variables: env.variables,
          buffer: new EventBuffer<StreamEvent>(STREAM_BUFFER_LIMIT),
          open: true,
          done: Promise.resolve(),
        };
        let opened!: (error?: string) => void;
        const openedOrBlocked = new Promise<string | undefined>((resolve) => (opened = resolve));
        // Native streams carry no deadline: timeout_ms is enforced here by cancelling.
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const close = (event: Extract<StreamEvent, { type: 'closed' }>, final: Record<string, unknown>) => {
          if (deadline !== undefined) clearTimeout(deadline);
          session.open = false;
          session.final = session.timedOut ? { ...final, outcome: 'timed_out', timeout_ms: timeout } : final;
          session.buffer.push(event);
          session.buffer.wake();
        };
        // Errors can quote resolved values (a URL with a token, a script message): mask them.
        const hide = (text: string) => maskSecrets(text, secretValues(env.maskedKeys, env.variables, ...streamMaps(session)));

        session.done = runRequestPipeline(
          {
            collectionId: ep.collection_id,
            folderId: ep.folder_id,
            request,
            variables: env.variables,
            requestScripts: args.run_scripts === false ? null : requestScriptsFromConfig(ep.config ?? {}),
            skipBeforeResponse: true,
            loadScope: { collection: async () => collection, folders: async () => folders },
          },
          grpcProtocol(
            (req, vars) => {
              // The variables after pre-request scripts: follow-up sends substitute these.
              session.variables = { ...vars };
              session.sentVariables = { ...vars };
              // Pre-request scripts can take a while: check the account again right before sending.
              // A switch away and back (A → B → A) retired this stream even though the account
              // matches again: it is not started either.
              sameAccount();
              if (session.retired) throw new Error('The signed-in account changed; the stream was not started.');
              deadline = setTimeout(() => {
                if (!session.open) return;
                session.timedOut = true;
                void deps.cancelGrpcStream(id).catch(() => false);
              }, timeout);
              // The deadline covers the stream only, not the environment sync after it.
              const clearDeadline = () => {
                if (deadline !== undefined) clearTimeout(deadline);
                deadline = undefined;
              };
              return deps
                .startGrpcStream(req, vars, id, (msg) => {
                  // Retired while the native side was still registering it (a cancel then finds
                  // nothing to cancel): cancel again now that it exists, and keep nothing.
                  if (session.retired) {
                    void deps.cancelGrpcStream(id).catch(() => false);
                    return;
                  }
                  session.buffer.push({ type: 'received', at: new Date().toISOString(), message: msg });
                })
                .finally(clearDeadline);
            },
            draft.auth
          ),
          {
            onExecuted: (meta) => {
              session.buffer.push({ type: 'sent', at: meta.timestamp, message: meta.grpc?.payload ?? request.payload });
              opened();
            },
          }
        ).then(
          async (result) => {
            if (result.outcome === 'blocked') {
              // A script can set a secret and then throw it: mask with the variables it left.
              session.variables = result.variables;
              const error = hide(result.error ?? '');
              opened(error);
              close(
                { type: 'closed', at: new Date().toISOString(), status_code: 2, status_message: 'Pre-request Script Error', error },
                { outcome: 'blocked', error, tests: shapeTests(result.tests), logs: result.logs.slice(-50).map(hide) }
              );
              return;
            }
            session.variables = result.variables;
            const resp = result.response;
            const final: Record<string, unknown> = {
              // Native streams end with status 0 either way; the message says whether a cancel ended it.
              outcome: resp.error ? 'failed' : resp.status_message === STREAM_CANCELLED_MESSAGE ? 'cancelled' : 'closed',
              status_code: resp.status_code,
              status_message: resp.status_message,
              ...(resp.error ? { error: hide(resp.error) } : {}),
              time_ms: resp.response_time_ms,
              trailers: redactHeaders(resp.metadata),
              tests: shapeTests(result.tests),
              logs: result.logs.slice(-50).map(hide),
              ...(result.scriptError ? { script_error: result.scriptError } : {}),
            };
            const changed = Object.keys(result.variables).filter((k) => env.variables[k] !== result.variables[k]);
            // Only for the account that started the stream, checked before each environment call:
            // a stream retired by a sign-out or switch writes nothing for the next account.
            const stillOwned = () => !session.retired && same();
            if (args.sync_environment !== false && env.id && changed.length > 0 && stillOwned()) {
              try {
                const envApi = guardedEnvSyncApi(deps.envApi, stillOwned, 'The signed-in account changed; the stream\'s variables were not saved.');
                const sync = await syncEnvironmentVariables(env.variables, result.variables, env.id, envApi);
                final.synced_keys = sync.syncedKeys;
                if (sync.syncedCount > 0) deps.onEnvironmentChanged(env.id);
              } catch (err) {
                final.sync_error = (err as Error)?.message ?? String(err);
              }
            }
            close(
              { type: 'closed', at: new Date().toISOString(), status_code: resp.status_code, status_message: resp.status_message, ...(resp.error ? { error: hide(resp.error) } : {}) },
              final
            );
          },
          (err) => {
            const message = hide((err as Error)?.message ?? String(err));
            opened(message);
            close({ type: 'closed', at: new Date().toISOString(), status_code: 14, status_message: 'Stream Failed', error: message }, { outcome: 'failed', error: message });
          }
        );
        streams.set(id, session);
        forget();

        const blocked = await openedOrBlocked;
        if (blocked !== undefined) {
          throw new Error(
            session.final?.outcome === 'blocked'
              ? `The pre-request script stopped the stream; nothing was sent: ${blocked}`
              : `The stream could not start: ${blocked}`
          );
        }
        // Let a refused call (bad address, unknown method, auth) close before calling it open.
        const sentSeq = session.buffer.lastSeq;
        if (session.open) await Promise.race([session.buffer.waitAfter(sentSeq, deps.startupWaitMs ?? STREAM_STARTUP_WAIT_MS), session.done]);
        if (!session.open && session.final?.outcome === 'failed') {
          throw new Error(`The stream closed right away: ${String(session.final.error ?? session.final.status_message ?? 'unknown error')}`);
        }
        return masked(
          { ...streamState(session), cursor: 0, next: 'Read with grpc_stream_read { stream_id, cursor: 0, wait_ms }.' },
          env,
          ...streamMaps(session)
        );
      },
    }),

    defineTool<{ stream_id: string; payload?: unknown; end_input?: boolean }>({
      name: 'grpc_stream_send',
      title: 'Send on gRPC stream',
      description:
        'Queue one more request message on an open client or bidirectional stream ({{variables}} are substituted), and/or pass end_input: true to half-close: ' +
        'the server sees the end of input (client streams usually reply then) and replies keep arriving. Server-streaming calls take no further messages.',
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          stream_id: streamIdProp,
          payload: { description: 'Request message (JSON object or string).' },
          end_input: { type: 'boolean', description: 'Half-close the request side after this message (or without one).' },
        },
        required: ['stream_id'],
        additionalProperties: false,
      },
      handler: async ({ stream_id, payload, end_input }) => {
        const s = stream(stream_id);
        if (!s.open) throw new Error('This stream is closed.');
        if (payload === undefined && !end_input) throw new Error('Pass a payload, end_input: true, or both.');
        if (s.inputClosed) throw new Error('The request side of this stream is closed (end_input was sent); read the replies with grpc_stream_read.');
        let seq: number | undefined;
        let resolved: unknown;
        if (payload !== undefined) {
          let message = payload;
          if (typeof message === 'string') {
            try {
              message = JSON.parse(message);
            } catch {
              throw new Error('payload is not valid JSON.');
            }
          }
          resolved = substituteDeep(freezeBuiltins(message, s.variables), s.variables);
          try {
            await deps.sendGrpcStreamMessage(s.id, resolved);
          } catch (err) {
            const text = (err as Error)?.message ?? String(err);
            throw new Error(
              /closed|not found/i.test(text)
                ? 'This stream takes no more messages: it is server-streaming, its input was closed, or it ended.'
                : maskSecrets(text, secretValues(s.env.maskedKeys, s.env.variables, ...streamMaps(s)))
            );
          }
          seq = s.buffer.push({ type: 'sent', at: new Date().toISOString(), message: resolved });
        }
        if (end_input) {
          await deps.finishGrpcStreamInput(s.id);
          s.inputClosed = true;
        }
        // The app hands the message to the stream's queue; the server may still reject it.
        return masked(
          {
            stream_id: s.id,
            ...(seq !== undefined ? { queued: true, seq } : {}),
            ...(end_input ? { input_closed: true } : {}),
          },
          s.env,
          ...streamMaps(s)
        );
      },
    }),

    defineTool<{ stream_id: string; cursor?: number; wait_ms?: number; max?: number }>({
      name: 'grpc_stream_read',
      title: 'Read gRPC stream',
      description:
        'Messages on a stream after `cursor` (0 for all kept), oldest first, waiting up to wait_ms for new ones. Pass the returned cursor next time. `closed` and `result` tell when and how it ended.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          stream_id: streamIdProp,
          cursor: { type: 'number' },
          wait_ms: waitProp,
          max: { type: 'number', description: `Most events to return (default ${DEFAULT_READ_MAX}).` },
        },
        required: ['stream_id'],
        additionalProperties: false,
      },
      timeoutMs: MAX_WAIT_MS + 10_000,
      handler: async ({ stream_id, cursor, wait_ms, max }) => {
        const s = stream(stream_id);
        const from = Math.max(0, Math.floor(cursor ?? 0));
        if (s.open) await s.buffer.waitAfter(from, clampWait(wait_ms));
        // A sign-out or switch during the wait retired the stream: its data is not returned.
        stream(stream_id);
        const page = s.buffer.read(from, Math.max(1, Math.min(1000, Math.floor(max ?? DEFAULT_READ_MAX))));
        return masked(
          {
            stream_id: s.id,
            events: page.events.map((e) => ({ seq: e.seq, ...e.item })),
            cursor: page.cursor,
            ...(page.dropped ? { dropped: page.dropped } : {}),
            more: page.more,
            closed: !s.open,
            ...(s.final ? { result: s.final } : {}),
          },
          s.env,
          ...streamMaps(s)
        );
      },
    }),

    defineTool<{ stream_id: string }>({
      name: 'grpc_stream_cancel',
      title: 'Cancel gRPC stream',
      description: 'Close a stream started with grpc_stream_start. Returns how it ended.',
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: { stream_id: streamIdProp },
        required: ['stream_id'],
        additionalProperties: false,
      },
      handler: async ({ stream_id }) => {
        const s = stream(stream_id);
        if (s.open) {
          s.cancelRequested = true;
          await deps.cancelGrpcStream(s.id);
          await Promise.race([s.done, sleep(5_000)]);
        }
        // Still open: the cancel was asked for but the stream has not reported its end yet.
        return masked({ ...streamState(s), ...(s.open ? { cancel_requested: true } : {}) }, s.env, ...streamMaps(s));
      },
    }),

    // -------------------------------------------------------------------------- FIX sessions
    defineTool<{ endpoint_id: string; environment_id?: string | null; wait_ms?: number }>({
      name: 'fix_connect',
      title: 'Connect FIX session',
      description:
        "Start the FIX session of a saved FIX endpoint (logon included), the same session the endpoint's FIX tab shows. Waits for logon up to wait_ms (default 10000).",
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string' },
          environment_id: { type: ['string', 'null'], description: 'Defaults to the active environment.' },
          wait_ms: waitProp,
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      timeoutMs: MAX_WAIT_MS + 10_000,
      handler: async ({ endpoint_id, environment_id, wait_ms }) => {
        // The account that asked, before the loads: its endpoint and credentials never start a
        // session once another account has signed in.
        const { same } = callerIdentity();
        const sameAccount = () => {
          if (!same()) throw new Error('The signed-in account changed; the FIX session was not started.');
        };
        const ep = await loadEndpoint(endpoint_id, 'fix');
        sameAccount();
        if (deps.fix.isActive(ep.id)) {
          return { ...fixState(ep.id), note: 'Already connected (from the FIX tab or an earlier call).' };
        }
        const env = await loadEnvironment(environment_id);
        sameAccount();
        deps.fix.start(ep.id, toFixConnectRequest(normalizeFixEndpointConfig(ep.config)), env.variables);
        await waitFix(ep.id, wait_ms === undefined ? 10_000 : clampWait(wait_ms), (st) =>
          !!st && (st.status === 'logged_on' || st.status === 'error' || st.status === 'disconnected')
        );
        return masked({ ...fixState(ep.id), endpoint_name: ep.name }, env);
      },
    }),

    defineTool<{
      endpoint_id: string;
      message?: string;
      msg_type?: string;
      fields?: Record<string, string | number> | Array<[string, string | number]>;
      environment_id?: string | null;
    }>({
      name: 'fix_send',
      title: 'Send FIX message',
      description:
        'Send an application message on a logged-on FIX session: either `message` as raw tag=value pairs separated by | (e.g. "35=D|55=AAPL|54=1|38=100"), ' +
        'or `msg_type` plus `fields` ({ "55": "AAPL" }). The session adds the header and trailer; {{variables}} are substituted.',
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string' },
          message: { type: 'string' },
          msg_type: { type: 'string', description: 'MsgType (tag 35), e.g. D for NewOrderSingle.' },
          fields: {
            type: ['object', 'array'],
            description: 'Tag → value ({ "55": "AAPL" }), or ordered [tag, value] pairs ([["55","AAPL"],["453","2"],["448","A"]]) for repeating groups.',
          },
          environment_id: { type: ['string', 'null'] },
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      handler: async ({ endpoint_id, message, msg_type, fields, environment_id }) => {
        // The account that asked: a message built from its environment never goes out on a
        // session another account (re)connected meanwhile.
        const { same } = callerIdentity();
        requireSignIn();
        if ((message === undefined) === (msg_type === undefined)) throw new Error('Pass either message or msg_type (with fields).');
        const raw = message ?? buildFixRaw(msg_type!, fields ?? {});
        const invalid = validateFixDraft(raw);
        if (invalid) throw new Error(invalid);
        const st = deps.fix.state(endpoint_id);
        if (st?.status !== 'logged_on') {
          throw new Error(`The FIX session is ${st?.status ?? 'not started'}; connect with fix_connect and wait for logged_on.`);
        }
        const env = await loadEnvironment(environment_id);
        if (!same()) throw new Error('The signed-in account changed; the FIX message was not sent.');
        if (deps.fix.state(endpoint_id)?.status !== 'logged_on') {
          throw new Error('The FIX session is no longer logged on; nothing was sent.');
        }
        await deps.fix.send(endpoint_id, raw, env.variables);
        return masked({ endpoint_id, sent: true, cursor_hint: 'Read the reply with fix_read_events.' }, env);
      },
    }),

    defineTool<{ endpoint_id: string; cursor?: string; wait_ms?: number; include_admin?: boolean; max?: number }>({
      name: 'fix_read_events',
      title: 'Read FIX events',
      description:
        'Session state and the messages after `cursor` (a message id from the last read; omit for everything kept), oldest first, waiting up to wait_ms for new ones. Heartbeats and other admin messages are left out unless include_admin.',
      tier: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          endpoint_id: { type: 'string' },
          cursor: { type: 'string' },
          wait_ms: waitProp,
          include_admin: { type: 'boolean' },
          max: { type: 'number', description: 'Most messages to return (default 100).' },
        },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      timeoutMs: MAX_WAIT_MS + 10_000,
      handler: async ({ endpoint_id, cursor, wait_ms, include_admin, max }) => {
        const relevant = (st: FixSessionRuntimeState | undefined) =>
          fixMessagesAfter(st?.messages ?? [], cursor).messages.filter((m) => include_admin || !m.is_admin);
        await waitFix(endpoint_id, clampWait(wait_ms), (st) => relevant(st).length > 0 || !deps.fix.isActive(endpoint_id));
        const st = deps.fix.state(endpoint_id);
        if (!st) throw new Error('No FIX session for this endpoint in API Lab. Start one with fix_connect.');
        const after = fixMessagesAfter(st.messages, cursor);
        const limit = Math.max(1, Math.min(1000, Math.floor(max ?? DEFAULT_READ_MAX)));
        const page = pageFixMessages(after.messages, limit, !!include_admin);
        const newest = page.lastSeen ?? cursor ?? st.messages[0]?.id ?? null;
        return {
          ...fixState(endpoint_id),
          messages: page.messages.map((m) => ({ id: m.id, ...shapeFixMessage(m) })),
          cursor: newest,
          more: page.more,
          ...(after.gap ? { gap: true } : {}),
          transport: st.transportLogs.slice(-10).map((l) => `${l.timestamp} ${l.level} ${l.detail}`),
        };
      },
    }),

    defineTool<{ endpoint_id: string; wait_ms?: number }>({
      name: 'fix_disconnect',
      title: 'Disconnect FIX session',
      description: 'Log out and close the FIX session of an endpoint (also if it was started in the FIX tab).',
      tier: 'execute',
      inputSchema: {
        type: 'object',
        properties: { endpoint_id: { type: 'string' }, wait_ms: waitProp },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      timeoutMs: MAX_WAIT_MS + 10_000,
      handler: async ({ endpoint_id, wait_ms }) => {
        if (!deps.fix.isActive(endpoint_id)) return { ...fixState(endpoint_id), note: 'Not connected.' };
        await deps.fix.disconnect(endpoint_id);
        await waitFix(endpoint_id, wait_ms === undefined ? 5_000 : clampWait(wait_ms), () => !deps.fix.isActive(endpoint_id));
        return fixState(endpoint_id);
      },
    }),

    defineTool<Record<string, never>>({
      name: 'list_active_sessions',
      title: 'List active sessions',
      description: 'Open gRPC streams (from MCP and the gRPC tab) and FIX sessions in API Lab.',
      tier: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: () => {
        const ui = deps.uiStream();
        return {
          grpc_streams: [
            ...mine().filter((s) => s.open).map((s) => ({ ...streamState(s), owner: 'mcp' })),
            ...(ui ? [{ stream_id: ui.streamId, endpoint: { id: ui.endpointId }, open: true, owner: 'app' }] : []),
          ],
          closed_mcp_streams: mine().filter((s) => !s.open).map((s) => s.id),
          fix_sessions: deps.fix
            .endpointIds()
            .map(fixState)
            .filter((f) => f.active || (f.status !== 'disconnected' && f.status !== 'error')),
        };
      },
    }),
  ];
}
