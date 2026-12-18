import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Workflow, WorkflowDefinition, WorkflowRun } from '@api-lab/api-types';
import {
  createWorkflowTools,
  RUN_TOOL_TIMEOUT_MS,
  summarizeRunResult,
  validateWorkflowDefinition,
  type LiveRunSnapshot,
  type WorkflowToolDeps,
} from './mcpWorkflowTools.ts';
import { dispatchMcpCall, toCatalog, type McpToolDefinition } from './mcpTools.ts';
import { executeWorkflow, type WorkflowExecutorAdapter, type WorkflowRunResult } from './workflowRunner.ts';
import { MASKED } from './mcpRedact.ts';

const now = '2026-12-15T00:00:00Z';
const SECRET = 'tok-secret-123';

/** Start → HTTP (with the token) → Evaluate (one passing, one failing test). */
function definition(): WorkflowDefinition {
  return {
    schema_version: 1,
    nodes: [
      { id: 'n_start', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
      {
        id: 'n_http',
        type: 'http_request',
        position: { x: 300, y: 0 },
        data: {
          label: 'Get items',
          override_method: 'GET',
          override_url: '{{BASE}}/items',
          override_headers: [['Authorization', 'Bearer {{API_TOKEN}}', true]],
        },
      },
      {
        id: 'n_eval',
        type: 'evaluate',
        position: { x: 600, y: 0 },
        data: {
          label: 'Check',
          evaluate_language: 'js',
          evaluate_inputs: [{ id: 'in1', name: 'request', path: '' }],
          evaluate_script: `
            pm.test("status is 200", function () { pm.expect(request.http.status).to.equal(200); });
            pm.test("has 3 items", function () { pm.expect(request.http.body.items.length).to.equal(3); });
            return request.http.body.echo;
          `,
        },
      },
    ],
    edges: [
      { id: 'e1', source: 'n_start', target: 'n_http', sourceHandle: 'next', targetHandle: 'in' },
      { id: 'e2', source: 'n_http', target: 'n_eval', sourceHandle: 'success', targetHandle: 'in' },
    ],
  } as WorkflowDefinition;
}

function adapter(httpCalls: any[] = []): WorkflowExecutorAdapter {
  const unused = async () => {
    throw new Error('unused');
  };
  return {
    resolveEndpoint: async () => null,
    fetchWorkflowFile: unused,
    executeHttp: async (req) => {
      httpCalls.push(req);
      return {
        status_code: 200,
        status_text: 'OK',
        response_time_ms: 5,
        response_size_bytes: 40,
        headers: { 'content-type': 'application/json' },
        // The server echoes the token back: it must not reach the MCP client.
        body: JSON.stringify({ items: [1, 2], echo: SECRET }),
      };
    },
    executeGrpcUnary: unused,
    startGrpcStream: unused,
    cancelGrpcStream: async () => true,
    connectFixSession: async () => {},
    sendFixMessage: async () => {},
    disconnectFixSession: async () => true,
  };
}

const ENV = { BASE: 'https://api.test', API_TOKEN: SECRET };

function wf(id: string, extra: Partial<Workflow> = {}): Workflow {
  return {
    id,
    workspace_id: 'w1',
    name: `Flow ${id}`,
    description: '',
    definition: definition(),
    sort_order: 0,
    version: 4,
    created_at: now,
    updated_at: now,
    ...extra,
  };
}

function savedRun(id: string, extra: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id,
    workflow_id: 'wf1',
    workspace_id: 'w1',
    mode: 'test',
    status: 'failed',
    total_steps: 3,
    passed_assertions: 1,
    failed_assertions: 1,
    duration_ms: 40,
    summary: { steps: [{ nodeId: 'n_eval', nodeLabel: 'Check', status: 'failed', durationMs: 3, assertionsPassed: 1, assertionsFailed: 1 }], meta: { firstErrorMessage: 'Assertion failed: has 3 items', firstErrorNodeLabel: 'Check' } },
    started_at: now,
    ...extra,
  } as WorkflowRun;
}

function harness(opts: { liveExtra?: Partial<LiveRunSnapshot>; onGet?: (path: string) => void } = {}) {
  const state = {
    workflows: [wf('wf1')] as Workflow[],
    runs: { wf1: [savedRun('h-old')] } as Record<string, WorkflowRun[]>,
    variables: [
      { id: 'v1', environment_id: 'env1', key: 'BASE', value: ENV.BASE, is_sensitive: false, local_value: null },
      { id: 'v2', environment_id: 'env1', key: 'API_TOKEN', value: SECRET, is_sensitive: true, local_value: null },
    ] as any[],
    endpoints: [{ id: 'ep1' }],
  };
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const changed: string[] = [];
  const removed: string[] = [];
  const invalidated: string[] = [];
  const finished: string[] = [];
  const dirty = new Set<string>();
  const running = new Map<string, { runId: string; abort: AbortController }>();
  const httpCalls: any[] = [];
  let conflict = false;
  /** The live collaboration room holds acknowledged edits that are not saved yet. */
  let roomUnsaved = false;
  let gate: Promise<void> | null = null;
  const identity = { user: 'u1' as string | null, listeners: [] as Array<() => void> };

  const route = async (method: string, path: string, body?: any): Promise<any> => {
    calls.push({ method, path, body });
    let r: RegExpMatchArray | null;
    if (method === 'GET' && path === '/workspaces/w1/workflows') {
      return state.workflows.map((w) => ({ ...w, node_count: w.definition.nodes.length, protocols: ['http'], file_count: 0, last_run_status: 'failed', last_run_at: now }));
    }
    if (method === 'GET' && path === '/workspaces/w1/endpoints') return state.endpoints;
    if (method === 'POST' && path === '/workspaces/w1/workflows') {
      const created = wf(`wf${state.workflows.length + 1}`, { name: body.name, definition: body.definition ?? { schema_version: 1, nodes: [], edges: [] }, version: 1 });
      state.workflows.push(created);
      return created;
    }
    if ((r = path.match(/^\/workflows\/(\w+)$/))) {
      const w = state.workflows.find((x) => x.id === r![1]);
      if (!w) throw new Error('Not found');
      if (method === 'GET') return w;
      if (method === 'PATCH') {
        if (conflict) throw new Error('workflow version mismatch: expected 4, but server has 5');
        // Mirrors the server's collab guard (apps/server/src/collab.rs begin_guarded_save).
        if (body.collab_guard && roomUnsaved) {
          throw new Error('conflict: workflow has unsaved collaborative edits; save or discard them in the editor first');
        }
        Object.assign(w, body.name ? { name: body.name } : {}, body.definition ? { definition: body.definition } : {}, { version: w.version + 1 });
        return w;
      }
      if (method === 'DELETE') {
        state.workflows = state.workflows.filter((x) => x !== w);
        return null;
      }
    }
    if (method === 'POST' && (r = path.match(/^\/workflows\/(\w+)\/duplicate$/))) {
      const copy = wf(`wf${state.workflows.length + 1}`, { name: 'Copy' });
      state.workflows.push(copy);
      return copy;
    }
    if ((r = path.match(/^\/workflows\/(\w+)\/runs$/))) {
      const list = (state.runs[r[1]] ??= []);
      if (method === 'GET') return list;
      if (method === 'POST') {
        const run = savedRun(`h${list.length + 1}`, { status: body.status });
        list.unshift(run);
        return run;
      }
      if (method === 'DELETE') {
        state.runs[r[1]] = [];
        return null;
      }
    }
    if (method === 'GET' && path === '/environments/env1/variables') {
      opts.onGet?.(path);
      return state.variables;
    }
    throw new Error(`unexpected ${method} ${path}`);
  };

  const deps: WorkflowToolDeps = {
    api: {
      get: (p) => route('GET', p),
      post: (p, b) => route('POST', p, b),
      patch: (p, b) => route('PATCH', p, b),
      put: (p, b) => route('PUT', p, b),
      delete: (p) => route('DELETE', p),
    },
    isSignedIn: () => true,
    getActiveWorkspaceId: () => 'w1',
    getActiveEnvironmentId: () => 'env1',
    environmentName: () => 'Dev',
    clientVersion: () => '0.1.262',
    isWorkflowDirty: (id) => dirty.has(id),
    workflowChanged: (w) => changed.push(w.id),
    workflowRemoved: (id) => removed.push(id),
    invalidate: (keys) => invalidated.push(...keys.map((k) => k.join(':'))),
    createAdapter: () => adapter(httpCalls),
    envApi: { get: (p) => route('GET', p), post: (p, b) => route('POST', p, b), put: (p, b) => route('PUT', p, b) },
    runs: {
      // Same call the workflow run store makes for the editor.
      start: async ({ workflowId, definition: def, mode, envVariables, adapter: a, runId }) => {
        const abort = new AbortController();
        running.set(workflowId, { runId, abort });
        try {
          if (gate) await gate;
          return await executeWorkflow(def, { runId, mode, envVariables, adapter: a, signal: abort.signal });
        } finally {
          running.delete(workflowId);
        }
      },
      stop: (id) => running.get(id)?.abort.abort(),
      isRunning: (id) => running.has(id),
      snapshot: (id): LiveRunSnapshot | undefined => {
        const r = running.get(id);
        return r
          ? { runId: r.runId, mode: 'test', status: 'running', isRunning: true, durationMs: 0, totalSteps: 0, passedAssertions: 0, failedAssertions: 0, nodeStates: { n_http: { status: 'running' } }, steps: [], logs: [], ...opts.liveExtra }
          : undefined;
      },
      finished: (id) => finished.push(id),
      liveRunIds: () => [...running.values()].map((r) => r.runId),
    },
    currentUserId: () => identity.user,
    onIdentityChange: (listener) => identity.listeners.push(listener),
    sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
    newRunId: (() => {
      let n = 0;
      return () => `run_${++n}`;
    })(),
  };
  const tools = createWorkflowTools(deps);
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const out = await dispatchMcpCall(tools, { tool, arguments: args });
    if (out.status === 'error') throw new Error(out.message);
    return out.value as any;
  };
  const callError = async (tool: string, args: Record<string, unknown> = {}) => {
    const out = await dispatchMcpCall(tools, { tool, arguments: args });
    assert.equal(out.status, 'error', `${tool} should fail`);
    return (out as { message: string }).message;
  };
  return {
    state, calls, changed, removed, invalidated, finished, dirty, httpCalls, tools, call, callError,
    aborted: (id: string) => running.get(id)?.abort.signal.aborted ?? false,
    switchUser: (user: string | null) => {
      identity.user = user;
      for (const l of identity.listeners) l();
    },
    setConflict: (v: boolean) => (conflict = v),
    setRoomUnsaved: (v: boolean) => (roomUnsaved = v),
    hold: () => {
      let release!: () => void;
      gate = new Promise((resolve) => (release = resolve));
      return () => {
        gate = null;
        release();
      };
    },
  };
}

const byName = (tools: McpToolDefinition[], name: string) => tools.find((t) => t.name === name)!;

test('catalog: 12 workflow tools with tiers, a long run timeout and describe on deletes', () => {
  const { tools } = harness();
  const tiers = Object.fromEntries(tools.map((t) => [t.name, t.tier]));
  assert.deepEqual(tiers, {
    list_workflows: 'read',
    get_workflow: 'read',
    validate_workflow: 'read',
    create_workflow: 'write',
    update_workflow: 'write',
    duplicate_workflow: 'write',
    run_workflow: 'execute',
    get_workflow_run: 'read',
    list_workflow_runs: 'read',
    stop_workflow_run: 'execute',
    delete_workflow: 'destructive',
    clear_workflow_runs: 'destructive',
  });
  const run = toCatalog(tools).find((t) => t.name === 'run_workflow')!;
  assert.equal((run._meta as any)['api-lab/timeout_ms'], RUN_TOOL_TIMEOUT_MS);
  assert.ok(byName(tools, 'delete_workflow').describe && byName(tools, 'clear_workflow_runs').describe);
});

test('validate: the canvas rules, endpoint references and filled-in defaults', () => {
  const ok = validateWorkflowDefinition(definition(), [{ id: 'ep1' }]);
  assert.equal(ok.valid, true, ok.errors.join('; '));
  assert.deepEqual(ok.warnings, []);
  assert.equal(ok.definition?.settings?.stop_on_failure, true);

  const bad = validateWorkflowDefinition(
    {
      schema_version: 1,
      nodes: [
        { id: 'a', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } },
        { id: 'a', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Dup' } },
        { id: 'b', type: 'teleport', data: { label: 'B' } },
        { id: 'c', type: 'http_request', data: {} },
        { id: 'd', type: 'grpc_unary', data: { label: 'D', endpoint_id: 'gone' } },
        { id: 'e', type: 'http_request', data: { label: 'E' } },
        { id: 'f', type: 'display', data: { label: 'F' }, parentId: 'a' },
      ],
      edges: [
        { id: 'x1', source: 'a', target: 'e', sourceHandle: 'next', targetHandle: 'in' },
        { id: 'x2', source: 'e', target: 'a' },
        { source: 'e', target: 'd' },
        { id: 'x1', source: 'a', target: 'd' },
      ],
    },
    [{ id: 'ep1' }]
  );
  assert.equal(bad.valid, false);
  const errors = bad.errors.join('\n');
  assert.match(errors, /duplicate node id "a"/);
  assert.match(errors, /unknown type "teleport"/);
  assert.match(errors, /node c: data.label is required/);
  assert.match(errors, /endpoint gone is not in this workspace/);
  assert.match(errors, /parentId must be a loop node/);
  assert.match(errors, /edge x2 .*cannot accept incoming edges/);
  assert.match(errors, /duplicate edge id "x1"/);
  const warnings = bad.warnings.join('\n');
  assert.match(warnings, /node e: no position/);
  assert.match(warnings, /edges\[2\]: no id/);
  assert.match(warnings, /node e: no endpoint \(or URL\) bound/);
  assert.doesNotMatch(warnings, /node d: no endpoint/);

  assert.match(validateWorkflowDefinition({ nodes: [{ id: 'n', type: 'note', data: { label: 'N' } }] }, null).warnings.join(), /no start node/);
  assert.equal(validateWorkflowDefinition('x', null).valid, false);
  assert.equal(validateWorkflowDefinition({ nodes: {} }, null).valid, false);
});

test('validate: edge handles, loop parent cycles, endpoint id type', () => {
  const start = { id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start' } };
  const http = { id: 'h', type: 'http_request', position: { x: 300, y: 0 }, data: { label: 'Call' } };
  const handles = validateWorkflowDefinition(
    { nodes: [start, http], edges: [{ id: 'e1', source: 's', target: 'h', sourceHandle: 'missing', targetHandle: 'in' }] },
    null
  );
  assert.match(handles.errors.join('\n'), /sourceHandle "missing" is not a port of start \(one of: next\)/);
  const okDefault = validateWorkflowDefinition({ nodes: [start, http], edges: [{ id: 'e1', source: 's', target: 'h' }] }, null);
  assert.equal(okDefault.valid, true, 'omitted handles follow the default port');

  const loop = (id: string, parentId?: string) => ({ id, type: 'loop', position: { x: 0, y: 0 }, data: { label: id }, ...(parentId ? { parentId } : {}) });
  assert.match(validateWorkflowDefinition({ nodes: [loop('L', 'L')] }, null).errors.join(), /loops back on itself/);
  assert.match(validateWorkflowDefinition({ nodes: [loop('A', 'B'), loop('B', 'A')] }, null).errors.join(), /loops back on itself/);
  assert.equal(validateWorkflowDefinition({ nodes: [loop('A'), loop('B', 'A')] }, null).errors.length, 0);

  const numeric = validateWorkflowDefinition({ nodes: [{ ...http, data: { label: 'Call', endpoint_id: 42 } }] }, [{ id: 'ep1' }]);
  assert.equal(numeric.valid, false);
  assert.match(numeric.errors.join(), /endpoint_id must be a string/);
});

test('list, get and validate', async () => {
  const h = harness();
  const list = await h.call('list_workflows');
  assert.equal(list.workflows[0].id, 'wf1');
  assert.equal(list.workflows[0].last_run.status, 'failed');

  h.dirty.add('wf1');
  const got = await h.call('get_workflow', { workflow_id: 'wf1' });
  assert.equal(got.open_with_unsaved_changes, true);
  assert.deepEqual(got.summary.edges, ['Start -> Get items [next→in]', 'Get items -> Check [success→in]']);
  assert.equal(got.definition.nodes.length, 3);
  assert.equal((await h.call('get_workflow', { workflow_id: 'wf1', include_definition: false })).definition, undefined);

  const v = await h.call('validate_workflow', { definition: { nodes: [{ id: 'x', type: 'grpc_unary', position: { x: 0, y: 0 }, data: { label: 'X', endpoint_id: 'nope' } }] } });
  assert.equal(v.valid, false);
  assert.match(v.errors[0], /endpoint nope/);
});

test('create and update: validated, versioned, refused over unsaved edits', async () => {
  const h = harness();
  const invalid = await h.callError('create_workflow', { name: 'X', definition: { nodes: [{ id: 'a', type: 'nope', data: { label: 'A' } }] } });
  assert.match(invalid, /not valid \(nothing was saved\)/);
  assert.ok(!h.calls.some((c) => c.method === 'POST'));

  const plain = await h.call('create_workflow', { name: '  Smoke  ' });
  assert.deepEqual(h.calls.at(-1)!.body, { name: 'Smoke' });
  assert.equal(plain.workflow.name, 'Smoke');

  const full = await h.call('create_workflow', { name: 'Full', definition: definition() });
  assert.equal(h.calls.at(-1)!.body.definition.nodes.length, 3);
  assert.ok(h.changed.includes(full.workflow.id));

  await h.call('update_workflow', { workflow_id: 'wf1', name: 'Renamed' });
  const patch = h.calls.find((c) => c.method === 'PATCH')!;
  assert.deepEqual(patch.body, { version: 4, collab_guard: true, name: 'Renamed' });
  assert.ok(h.changed.includes('wf1'));

  assert.match(await h.callError('update_workflow', { workflow_id: 'wf1' }), /Nothing to change/);
  h.setConflict(true);
  assert.match(await h.callError('update_workflow', { workflow_id: 'wf1', name: 'Again' }), /version conflict/);
  h.setConflict(false);
  h.dirty.add('wf1');
  assert.match(await h.callError('update_workflow', { workflow_id: 'wf1', name: 'Again' }), /unsaved edits/);

  const dup = await h.call('duplicate_workflow', { workflow_id: 'wf1' });
  assert.equal(dup.workflow.name, 'Copy');
});

test('update: an edit the collaboration room acknowledged after the tab check is not overwritten', async () => {
  const h = harness();
  const before = structuredClone(h.state.workflows.find((w) => w.id === 'wf1')!);
  // The tab is clean at both client checks: the edit is no longer pending on the client, it was
  // acknowledged by the room (which saves it only later). Every PATCH asks the server to guard it.
  h.setRoomUnsaved(true);
  const err = await h.callError('update_workflow', { workflow_id: 'wf1', definition: definition() });
  assert.match(err, /changed while saving \(unsaved edits in the open editor; nothing was changed\).*retry/);
  const patch = h.calls.find((c) => c.method === 'PATCH')!;
  assert.equal(patch.body.collab_guard, true);
  assert.deepEqual(h.state.workflows.find((w) => w.id === 'wf1'), before);
  assert.deepEqual(h.changed, []);

  h.setRoomUnsaved(false);
  await h.call('update_workflow', { workflow_id: 'wf1', name: 'Saved' });
  assert.deepEqual(h.changed, ['wf1']);
});

test('run: same result as the editor path, secrets masked, run saved to history', async () => {
  const h = harness();
  const viaTool = await h.call('run_workflow', { workflow_id: 'wf1' });

  // The editor runs the same definition with the environment's values through executeWorkflow.
  const direct: WorkflowRunResult = await executeWorkflow(definition(), {
    mode: 'test',
    envVariables: { ...ENV },
    adapter: adapter(),
    signal: new AbortController().signal,
  });
  const expected = summarizeRunResult(direct);
  const strip = (s: any) => s.steps.map(({ duration_ms: _d, ...rest }: any) => rest);
  assert.equal(viaTool.status, direct.status);
  assert.equal(viaTool.status, 'failed');
  assert.deepEqual(viaTool.assertions, { passed: 1, failed: 1 });
  assert.deepEqual(strip(viaTool), strip(expected));
  assert.equal(viaTool.failing_steps[0].label, 'Check');
  assert.equal(viaTool.failing_steps[0].failed_assertions[0].name, 'has 3 items');

  // The real token went out on the wire but is masked in what the client sees.
  assert.equal(h.httpCalls[0].headers?.Authorization ?? h.httpCalls[0].headers?.authorization, `Bearer ${SECRET}`);
  const text = JSON.stringify(viaTool);
  assert.ok(!text.includes(SECRET), 'token leaked');
  assert.equal(viaTool.failing_steps[0].response.result, MASKED);

  assert.equal(viaTool.after_run.saved_to_history, true);
  assert.equal(viaTool.after_run.environment_sync, 'nothing to sync');
  const post = h.calls.find((c) => c.method === 'POST' && c.path === '/workflows/wf1/runs')!;
  assert.equal(post.body.workflow_version, 4);
  assert.equal(post.body.workflow_is_draft, false);
  assert.equal(post.body.environment_name, 'Dev');
  assert.deepEqual(h.finished, ['wf1']);
  assert.ok(h.invalidated.includes('workflow_runs:wf1'));
});

test('run: overrides, no environment, unsaved tab note', async () => {
  const h = harness();
  h.dirty.add('wf1');
  const out = await h.call('run_workflow', { workflow_id: 'wf1', environment_id: null, variables: { BASE: 'https://other.test' } });
  assert.equal(h.httpCalls[0].url ?? h.httpCalls[0].request?.url, 'https://other.test/items');
  assert.match(out.notes.join(' '), /unsaved edits; this run used the saved version/);
  assert.match(out.notes.join(' '), /No environment/);
  assert.ok(!h.calls.some((c) => c.path.startsWith('/environments/')));
});

test('run: background runs, polling, refusing a second run, stop', async () => {
  const h = harness();
  assert.match(await h.callError('run_workflow', { workflow_id: 'wf1', mode: 'live' }), /wait: false/);

  const release = h.hold();
  const started = await h.call('run_workflow', { workflow_id: 'wf1', wait: false });
  assert.deepEqual([started.run_id, started.status], ['run_1', 'running']);
  assert.match(await h.callError('run_workflow', { workflow_id: 'wf1' }), /already running/);

  const live = await h.call('get_workflow_run', { run_id: 'run_1' });
  assert.equal(live.running, true);
  assert.deepEqual(live.nodes, [{ node_id: 'n_http', status: 'running' }]);

  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const done = await h.call('get_workflow_run', { run_id: 'run_1' });
  assert.equal(done.status, 'failed');
  assert.equal(done.total_steps > 0, true);

  assert.match(await h.callError('stop_workflow_run', { workflow_id: 'wf1' }), /not running/);
  const release2 = h.hold();
  await h.call('run_workflow', { workflow_id: 'wf1', wait: false });
  const stopping = h.call('stop_workflow_run', { workflow_id: 'wf1' });
  // The stop must reach the run before it is allowed to go on.
  for (let i = 0; i < 50 && !h.aborted('wf1'); i++) await new Promise((r) => setTimeout(r, 1));
  assert.equal(h.aborted('wf1'), true, 'stop_workflow_run aborts the run');
  release2();
  const stopped = await stopping;
  assert.deepEqual([stopped.run_id, stopped.status], ['run_2', 'stopped']);
  assert.equal(stopped.after_run.saved_to_history, true);
  assert.equal(h.state.runs.wf1[0].status, 'stopped', 'the saved record is the stopped run');
});

test('run: tracked runs belong to the account that started them', async () => {
  const h = harness();
  await h.call('run_workflow', { workflow_id: 'wf1' });
  assert.equal((await h.call('get_workflow_run', { run_id: 'run_1' })).run_id, 'run_1');
  h.switchUser('u2');
  assert.match(await h.callError('get_workflow_run', { run_id: 'run_1' }), /Unknown run/);
});

test('run: an account change before the finish writes nothing for the old account', async () => {
  const h = harness();
  const before = h.state.runs.wf1.length;
  const release = h.hold();
  await h.call('run_workflow', { workflow_id: 'wf1', wait: false });
  h.switchUser('u2');
  // The app's live run started before the switch is not shown to the new account.
  const seen = await h.call('get_workflow_run', { workflow_id: 'wf1' });
  assert.equal(seen.source, 'history');
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.state.runs.wf1.length, before, 'no history record saved for the previous account');
  assert.deepEqual(h.finished, []);
});

test('validate: workflow variables must be well-formed', () => {
  const bad = validateWorkflowDefinition({
    schema_version: 1,
    nodes: [{ id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start', variables: [null, { id: 'v', key: 'K', value: 1 }] } }],
    edges: [],
    variables: [{ id: 'a', key: 'A', value: 'x', type: 'forever' }],
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => /data\.variables\[0\]: must be an object/.test(e)));
  assert.ok(bad.errors.some((e) => /data\.variables\[1\]: value must be a string/.test(e)));
  assert.ok(bad.errors.some((e) => /definition\.variables\[0\]: type must be/.test(e)));
  const good = validateWorkflowDefinition({
    schema_version: 1,
    nodes: [{ id: 's', type: 'start', position: { x: 0, y: 0 }, data: { label: 'Start', variables: [{ id: 'v', key: 'K', value: '1' }] } }],
    edges: [],
    variables: [{ id: 'a', key: 'A', value: 'x', type: 'persistent', rule: { type: 'increment', step: 1 } }],
  });
  assert.deepEqual(good.errors, []);
});

test('history: saved diagnostics are masked when read', async () => {
  const h = harness();
  h.state.runs.wf1.unshift(
    savedRun('h-leak', {
      environment_id: 'env1',
      summary: { steps: [{ nodeId: 'n', nodeLabel: 'Call', status: 'failed', durationMs: 1, error: `401 for token ${SECRET}` }], meta: { firstErrorMessage: `bad token ${SECRET}` } },
    } as any)
  );
  const list = await h.call('list_workflow_runs', { workflow_id: 'wf1' });
  const one = await h.call('get_workflow_run', { workflow_id: 'wf1', run_id: 'h-leak' });
  for (const out of [list, one]) assert.equal(JSON.stringify(out).includes(SECRET), false);
  assert.match(one.first_error.message, /bad token/);
});

test('run: a short wait returns the live state', async () => {
  const h = harness();
  const release = h.hold();
  const out = await h.call('run_workflow', { workflow_id: 'wf1', wait_ms: 1 });
  assert.equal(out.running, true);
  assert.equal(out.run_id, 'run_1');
  release();
});

test('history: list and read saved runs', async () => {
  const h = harness();
  const list = await h.call('list_workflow_runs', { workflow_id: 'wf1' });
  assert.equal(list.total, 1);
  assert.equal(list.runs[0].first_error.message, 'Assertion failed: has 3 items');
  assert.equal(list.runs[0].steps, undefined);

  const last = await h.call('get_workflow_run', { workflow_id: 'wf1' });
  assert.equal(last.source, 'history');
  assert.equal(last.steps.length, 1);
  assert.equal((await h.call('get_workflow_run', { workflow_id: 'wf1', run_id: 'h-old' })).id, 'h-old');
  assert.match(await h.callError('get_workflow_run', { workflow_id: 'wf1', run_id: 'zzz' }), /not in the history/);
  assert.match(await h.callError('get_workflow_run', { run_id: 'zzz' }), /Unknown run/);
  assert.match(await h.callError('get_workflow_run', {}), /Pass run_id/);
});

test('deletes describe their target and clean up', async () => {
  const h = harness();
  const del = byName(h.tools, 'delete_workflow');
  const d = await del.describe!({ workflow_id: 'wf1' } as any);
  assert.equal(d.summary, 'Delete workflow "Flow wf1"');
  assert.match(d.details![0], /3 nodes, 0 files, 1 saved runs/);

  const clear = byName(h.tools, 'clear_workflow_runs');
  assert.match((await clear.describe!({ workflow_id: 'wf1' } as any)).details![0], /1 saved run are deleted/);
  await h.call('clear_workflow_runs', { workflow_id: 'wf1' });
  assert.deepEqual(h.state.runs.wf1, []);

  await h.call('delete_workflow', { workflow_id: 'wf1' });
  assert.deepEqual(h.removed, ['wf1']);
  assert.equal(h.state.workflows.length, 0);
});

test('run: the account is bound before the run inputs load', async () => {
  let switchTo: ((u: string | null) => void) | null = null;
  const h = harness({ onGet: () => switchTo?.('u2') });
  switchTo = h.switchUser;
  assert.match(await h.callError('run_workflow', { workflow_id: 'wf1' }), /account changed/);
  assert.equal(h.httpCalls.length, 0, 'no run started with the previous account\'s variables');
});

test('run: the app snapshot is masked like the tracked run', async () => {
  const scriptSecret = 'sess-value-abcdef';
  const h = harness({
    liveExtra: {
      startedAt: new Date(Date.now() + 1000).toISOString(),
      environmentUpdates: { SESSION_TOKEN: scriptSecret },
      logs: [
        { timestamp: 't', level: 'info', message: `token ${SECRET}` },
        { timestamp: 't', level: 'info', message: `set SESSION_TOKEN=${scriptSecret}` },
      ],
    },
  });
  const release = h.hold();
  await h.call('run_workflow', { workflow_id: 'wf1', wait: false });
  for (const args of [{ workflow_id: 'wf1' }, { run_id: 'run_1' }]) {
    const text = JSON.stringify(await h.call('get_workflow_run', args));
    assert.ok(!text.includes(SECRET), `environment secret leaked via ${JSON.stringify(args)}`);
    assert.ok(!text.includes(scriptSecret), `script-set secret leaked via ${JSON.stringify(args)}`);
  }
  release();
  await new Promise((resolve) => setTimeout(resolve, 30));
});

test('run: a live run held at an account change stays hidden whatever its start time', async () => {
  // A start time at (or after) the change cannot make the previous account's run visible.
  const h = harness({ liveExtra: { startedAt: '2999-01-01T00:00:00.000Z' } });
  const release = h.hold();
  await h.call('run_workflow', { workflow_id: 'wf1', wait: false });
  h.switchUser('u2');
  const seen = await h.call('get_workflow_run', { workflow_id: 'wf1' });
  assert.equal(seen.source, 'history');
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
});
