import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type {
  HttpExecutionRequest,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
} from '@api-lab/api-types';
import {
  aggregateLoopResults,
  applyLoopContainment,
  buildLoopIterationVariables,
  canNodeBeInsideLoop,
  clampLoopSizeToChildren,
  computeLoopDropHint,
  expandNodeRemovalWithChildren,
  fitLoopToChildren,
  isAltDragEvent,
  findLoopContainerForNode,
  formatLoopProgress,
  getLoopBoundaryViolation,
  getLoopEntryNodes,
  getLoopProgressRatio,
  LOOP_DEFAULT_COUNT,
  LOOP_MAX_ITERATIONS,
  normalizeLoopCount,
  orderNodesParentFirst,
  shouldContinueLoop,
  summarizeLoopIteration,
} from './workflowLoop.ts';
import { executeWorkflow, type WorkflowExecutorAdapter, type WorkflowRuntimeEvent } from './workflowRunner.ts';
import { validateWorkflowConnection } from './workflowSchema.ts';

function node(
  id: string,
  type: WorkflowNode['type'],
  extra: Partial<WorkflowNode> = {},
  data: Partial<WorkflowNode['data']> = {}
): WorkflowNode {
  return { id, type, position: { x: 0, y: 0 }, data: { label: id, ...data }, ...extra };
}

function edge(source: string, target: string, sourceHandle?: string, targetHandle?: string): WorkflowEdge {
  return { id: `${source}->${target}:${sourceHandle ?? ''}`, source, target, sourceHandle, targetHandle };
}

const SIZE = (n: WorkflowNode) =>
  n.type === 'loop' ? { width: n.width ?? 400, height: n.height ?? 300 } : { width: 100, height: 60 };

describe('workflowLoop helpers', () => {
  it('normalizes loop counts: defaults, floors, clamps, and accepts 0', () => {
    assert.equal(normalizeLoopCount(undefined), LOOP_DEFAULT_COUNT);
    assert.equal(normalizeLoopCount(''), LOOP_DEFAULT_COUNT);
    assert.equal(normalizeLoopCount('abc'), LOOP_DEFAULT_COUNT);
    assert.equal(normalizeLoopCount(0), 0);
    assert.equal(normalizeLoopCount('7'), 7);
    assert.equal(normalizeLoopCount(4.9), 4);
    assert.equal(normalizeLoopCount(-5), 0);
    assert.equal(normalizeLoopCount(1e9), LOOP_MAX_ITERATIONS);
  });

  it('exposes loop.index / loop.iteration / loop.count without mutating the base map', () => {
    const base = { token: 'abc' };
    const vars = buildLoopIterationVariables(base, 2, 5);
    assert.deepEqual(vars, { token: 'abc', 'loop.index': '2', 'loop.iteration': '3', 'loop.count': '5' });
    assert.deepEqual(base, { token: 'abc' });
  });

  it('finds iteration entry nodes ignoring file assets, notes and inner-wired targets', () => {
    const nodes = [
      node('L', 'loop'),
      node('a', 'http_request', { parentId: 'L' }),
      node('b', 'display', { parentId: 'L' }),
      node('c', 'transform', { parentId: 'L' }),
      node('f', 'file_asset', { parentId: 'L' }),
      node('n', 'note', { parentId: 'L' }),
      node('outside', 'http_request'),
    ];
    const edges = [edge('a', 'b'), edge('f', 'c', 'file', 'file')];
    assert.deepEqual(
      getLoopEntryNodes(nodes, edges, 'L').map((n) => n.id),
      ['a', 'c']
    );
  });

  it('summarizes iterations and aggregates totals, failures and cancellation', () => {
    const ok = summarizeLoopIteration(0, [
      { nodeId: 'a', nodeLabel: 'Fetch', status: 'passed', output: { body: { id: 1 } } },
      { nodeId: 'b', nodeLabel: 'Eval', status: 'passed', output: { result: 42 } },
    ]);
    assert.deepEqual(ok, { index: 0, status: 'passed', output: 42, nodes: { Fetch: { id: 1 }, Eval: 42 } });

    const bad = summarizeLoopIteration(1, [
      { nodeId: 'a', nodeLabel: 'Fetch', status: 'failed', error: 'HTTP 500', output: { body_text: 'oops' } },
    ]);
    assert.equal(bad.status, 'failed');
    assert.equal(bad.error, 'HTTP 500');

    const cancelled = summarizeLoopIteration(2, [], true);
    assert.equal(cancelled.status, 'stopped');

    assert.equal(aggregateLoopResults(2, [ok, { ...ok, index: 1 }]).status, 'passed');
    const failedAgg = aggregateLoopResults(3, [ok, bad]);
    assert.deepEqual([failedAgg.status, failedAgg.completed, failedAgg.failed], ['failed', 2, 1]);
    assert.equal(aggregateLoopResults(3, [ok], true).status, 'stopped');
    assert.deepEqual(aggregateLoopResults(0, []), {
      status: 'passed',
      total: 0,
      completed: 0,
      failed: 0,
      iterations: [],
    });
  });

  it('decides continuation on failure / cancel', () => {
    const passed = summarizeLoopIteration(0, []);
    const failed = summarizeLoopIteration(0, [{ nodeId: 'a', nodeLabel: 'a', status: 'failed' }]);
    assert.equal(shouldContinueLoop(passed, false, false), true);
    assert.equal(shouldContinueLoop(failed, false, false), false);
    assert.equal(shouldContinueLoop(failed, true, false), true);
    assert.equal(shouldContinueLoop(passed, true, true), false);
  });

  it('formats progress and ratio (N = 0 is complete)', () => {
    assert.equal(formatLoopProgress({ completed: 3, total: 10, failed: 0 }), '3 / 10');
    assert.equal(formatLoopProgress(undefined), '');
    assert.equal(getLoopProgressRatio({ completed: 3, total: 10, failed: 0 }), 0.3);
    assert.equal(getLoopProgressRatio({ completed: 0, total: 0, failed: 0 }), 1);
    assert.equal(getLoopProgressRatio(undefined), 0);
  });

  it('only allows non-start, non-loop nodes inside a loop', () => {
    assert.equal(canNodeBeInsideLoop('http_request'), true);
    assert.equal(canNodeBeInsideLoop('start'), false);
    assert.equal(canNodeBeInsideLoop('loop'), false);
  });

  it('reports loop boundary violations but lets file assets cross', () => {
    const loop = node('L', 'loop');
    const inner = node('i', 'http_request', { parentId: 'L' });
    const inner2 = node('i2', 'display', { parentId: 'L' });
    const outer = node('o', 'http_request');
    const file = node('f', 'file_asset');
    assert.equal(getLoopBoundaryViolation(inner, inner2), null);
    assert.equal(getLoopBoundaryViolation(outer, loop), null);
    assert.match(getLoopBoundaryViolation(outer, inner) || '', /connect to the Loop node/);
    assert.match(getLoopBoundaryViolation(inner, outer) || '', /Done output/);
    assert.match(getLoopBoundaryViolation(loop, inner) || '', /automatically/);
    assert.equal(getLoopBoundaryViolation(file, inner), null);

    const nodes = [loop, inner, inner2, outer, node('s', 'start')];
    assert.equal(validateWorkflowConnection(nodes, [], { source: 'o', target: 'i' }).valid, false);
    assert.equal(validateWorkflowConnection(nodes, [], { source: 'i', target: 'i2' }).valid, true);
    assert.equal(validateWorkflowConnection(nodes, [], { source: 's', target: 'L' }).valid, true);
  });

  it('detects the loop container under a dragged node and re-parents in/out', () => {
    const loop = node('L', 'loop', { position: { x: 100, y: 100 }, width: 400, height: 300 });
    const free = node('a', 'http_request', { position: { x: 200, y: 150 } });
    const outside = node('b', 'http_request', { position: { x: 900, y: 900 } });
    const start = node('s', 'start', { position: { x: 200, y: 150 } });
    const def: WorkflowDefinition = {
      schema_version: 1,
      nodes: [free, outside, start, loop],
      edges: [edge('s', 'a'), edge('a', 'b')],
    };
    assert.equal(findLoopContainerForNode(free, def.nodes, SIZE)?.id, 'L');
    assert.equal(findLoopContainerForNode(outside, def.nodes, SIZE), null);
    assert.equal(findLoopContainerForNode(start, def.nodes, SIZE), null);

    const into = applyLoopContainment(def, ['a', 'b', 's'], SIZE);
    const movedA = into.nodes.find((n) => n.id === 'a')!;
    assert.equal(movedA.parentId, 'L');
    assert.deepEqual(movedA.position, { x: 100, y: 50 });
    // parent precedes child after the move
    assert.ok(into.nodes.findIndex((n) => n.id === 'L') < into.nodes.findIndex((n) => n.id === 'a'));
    // edges crossing the new boundary are removed
    assert.deepEqual(into.edges, []);
    // unchanged when nothing moves across a boundary
    assert.equal(applyLoopContainment(def, ['b'], SIZE), def);

    // drag back out with Alt: absolute position restored
    const dragged: WorkflowDefinition = {
      ...into,
      nodes: into.nodes.map((n) => (n.id === 'a' ? { ...n, position: { x: 600, y: 50 } } : n)),
    };
    const out = applyLoopContainment(dragged, ['a'], SIZE, { detachFromParent: true });
    const outA = out.nodes.find((n) => n.id === 'a')!;
    assert.equal(outA.parentId, undefined);
    assert.deepEqual(outA.position, { x: 700, y: 150 });
  });

  it('orders parents first and expands loop removal to children', () => {
    const nodes = [node('c', 'http_request', { parentId: 'L' }), node('x', 'start'), node('L', 'loop')];
    assert.deepEqual(orderNodesParentFirst(nodes).map((n) => n.id), ['L', 'c', 'x']);
    const ordered = [node('L', 'loop'), node('c', 'display', { parentId: 'L' })];
    assert.equal(orderNodesParentFirst(ordered), ordered);
    assert.deepEqual(
      Array.from(expandNodeRemovalWithChildren(nodes, ['L'])).sort(),
      ['L', 'c']
    );
  });
});

// ---------------------------------------------------------------------------
// Runner integration
// ---------------------------------------------------------------------------

function makeAdapter(
  onHttp: (req: HttpExecutionRequest) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown }
): WorkflowExecutorAdapter {
  return {
    resolveEndpoint: async () => null,
    fetchWorkflowFile: async () => {
      throw new Error('unused');
    },
    executeHttp: async (req) => {
      const res = await onHttp(req);
      return {
        status_code: res.status,
        status_text: res.status >= 400 ? 'ERR' : 'OK',
        response_time_ms: 1,
        response_size_bytes: 10,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(res.body),
      };
    },
    executeGrpcUnary: async () => {
      throw new Error('unused');
    },
    startGrpcStream: async () => {
      throw new Error('unused');
    },
    cancelGrpcStream: async () => true,
    connectFixSession: async () => {},
    sendFixMessage: async () => {},
    disconnectFixSession: async () => true,
  };
}

function loopDefinition(count: number, opts: { continueOnError?: boolean } = {}): WorkflowDefinition {
  return {
    schema_version: 1,
    settings: { stop_on_failure: true },
    nodes: [
      node('s', 'start', {}, { label: 'Main' }),
      node('L', 'loop', {}, { label: 'Each Page', loop_count: count, loop_continue_on_error: opts.continueOnError }),
      node(
        'req',
        'http_request',
        { parentId: 'L' },
        {
          label: 'Fetch Page',
          override_method: 'GET',
          override_url: 'https://api.test/items?page={{loop.index}}&n={{loop.iteration}}/{{loop.count}}',
          rules: [{ id: 'r', target: 'status_code', operator: 'equals', expected: '200' }],
        }
      ),
      node('after', 'display', {}, { label: 'After' }),
    ],
    edges: [edge('s', 'L', 'next', 'in'), edge('L', 'after', 'done', 'in')],
  };
}

describe('workflowRunner Loop node', () => {
  it('runs inner nodes N times with loop.index, emits real progress and outputs an array', async () => {
    const urls: string[] = [];
    const events: WorkflowRuntimeEvent[] = [];
    const result = await executeWorkflow(loopDefinition(3), {
      mode: 'test',
      envVariables: {},
      signal: new AbortController().signal,
      adapter: makeAdapter((req) => {
        urls.push(req.url);
        return { status: 200, body: { page: urls.length - 1 } };
      }),
      onEvent: (e) => events.push(e),
    });

    assert.deepEqual(urls, [
      'https://api.test/items?page=0&n=1/3',
      'https://api.test/items?page=1&n=2/3',
      'https://api.test/items?page=2&n=3/3',
    ]);
    const progress = events
      .filter((e): e is Extract<WorkflowRuntimeEvent, { type: 'loop_progress' }> => e.type === 'loop_progress')
      .map((e) => `${e.progress.completed}/${e.progress.total}`);
    assert.deepEqual(progress, ['0/3', '1/3', '2/3', '3/3']);

    const loopStep = result.steps.find((s) => s.nodeId === 'L')!;
    assert.equal(loopStep.status, 'passed');
    assert.deepEqual(
      (loopStep.output?.body as any[]).map((it) => [it.index, it.status, it.output]),
      [
        [0, 'passed', { page: 0 }],
        [1, 'passed', { page: 1 }],
        [2, 'passed', { page: 2 }],
      ]
    );
    const innerSteps = result.steps.filter((s) => s.nodeId === 'req');
    assert.deepEqual(innerSteps.map((s) => s.loopIndex), [0, 1, 2]);
    assert.ok(innerSteps.every((s) => s.startNodeId === 's' && s.startNodeLabel === 'Main'));
    // downstream of Done ran once with the aggregate
    assert.equal(result.steps.filter((s) => s.nodeId === 'after').length, 1);
    assert.equal(result.status, 'passed');
    // loop.* never leaks into workflow variables
    assert.equal(result.variables['loop.index'], undefined);
  });

  it('handles N = 0: no inner runs, empty array output, continues to Done', async () => {
    let calls = 0;
    const events: WorkflowRuntimeEvent[] = [];
    const result = await executeWorkflow(loopDefinition(0), {
      mode: 'test',
      envVariables: {},
      signal: new AbortController().signal,
      adapter: makeAdapter(() => {
        calls++;
        return { status: 200, body: {} };
      }),
      onEvent: (e) => events.push(e),
    });
    assert.equal(calls, 0);
    const loopStep = result.steps.find((s) => s.nodeId === 'L')!;
    assert.deepEqual(loopStep.output?.body, []);
    assert.equal(loopStep.status, 'passed');
    assert.ok(result.steps.some((s) => s.nodeId === 'after'));
    assert.ok(
      events.some((e) => e.type === 'loop_progress' && e.progress.total === 0 && e.progress.completed === 0)
    );
  });

  it('stops at the first failing iteration and routes to failure', async () => {
    let calls = 0;
    const def = loopDefinition(5);
    def.nodes.push(node('onFail', 'display', {}, { label: 'On Fail' }));
    def.edges.push(edge('L', 'onFail', 'failure', 'in'));
    const result = await executeWorkflow(def, {
      mode: 'test',
      envVariables: {},
      signal: new AbortController().signal,
      adapter: makeAdapter(() => {
        calls++;
        return calls === 2 ? { status: 500, body: { err: true } } : { status: 200, body: {} };
      }),
    });
    assert.equal(calls, 2);
    const loopStep = result.steps.find((s) => s.nodeId === 'L')!;
    assert.equal(loopStep.status, 'failed');
    assert.deepEqual((loopStep.output?.body as any[]).map((it) => it.status), ['passed', 'failed']);
    assert.ok(result.steps.some((s) => s.nodeId === 'onFail'));
    assert.ok(!result.steps.some((s) => s.nodeId === 'after'));
    assert.equal(result.status, 'failed');
  });

  it('keeps iterating when continue-on-error is enabled', async () => {
    let calls = 0;
    const result = await executeWorkflow(loopDefinition(4, { continueOnError: true }), {
      mode: 'test',
      envVariables: {},
      signal: new AbortController().signal,
      adapter: makeAdapter(() => {
        calls++;
        return calls === 2 ? { status: 500, body: {} } : { status: 200, body: {} };
      }),
    });
    assert.equal(calls, 4);
    const loopStep = result.steps.find((s) => s.nodeId === 'L')!;
    assert.deepEqual(
      (loopStep.output?.body as any[]).map((it) => it.status),
      ['passed', 'failed', 'passed', 'passed']
    );
    assert.equal(loopStep.status, 'failed');
  });

  it('stops iterating when the run is cancelled mid-loop', async () => {
    const controller = new AbortController();
    let calls = 0;
    const events: WorkflowRuntimeEvent[] = [];
    const result = await executeWorkflow(loopDefinition(10), {
      mode: 'test',
      envVariables: {},
      signal: controller.signal,
      adapter: makeAdapter(() => {
        calls++;
        if (calls === 3) controller.abort();
        return { status: 200, body: {} };
      }),
      onEvent: (e) => events.push(e),
    });
    assert.equal(calls, 3);
    assert.equal(result.status, 'stopped');
    const loopStatus = events.filter(
      (e): e is Extract<WorkflowRuntimeEvent, { type: 'node_status' }> => e.type === 'node_status' && e.nodeId === 'L'
    );
    assert.equal(loopStatus[loopStatus.length - 1].status, 'stopped');
    assert.ok(!result.steps.some((s) => s.nodeId === 'after'));
  });

  it('keeps a dragged child glued to its loop and grows the loop to fit it', () => {
    const loop = node('L', 'loop', { position: { x: 100, y: 100 }, width: 400, height: 300 });
    const child = node('a', 'http_request', { parentId: 'L', position: { x: 600, y: 50 } });
    const def: WorkflowDefinition = { schema_version: 1, nodes: [loop, child], edges: [] };

    const glued = applyLoopContainment(def, ['a'], SIZE);
    const a = glued.nodes.find((n) => n.id === 'a')!;
    const L = glued.nodes.find((n) => n.id === 'L')!;
    assert.equal(a.parentId, 'L');
    assert.deepEqual(a.position, { x: 600, y: 50 });
    // 600 + 100 (child width) + 12 (right padding)
    assert.equal(L.width, 712);
    assert.equal(L.height, 300);
    assert.deepEqual(L.position, { x: 100, y: 100 });
  });

  it('fits a loop to children past the left/top edge without moving them on screen', () => {
    const loop = node('L', 'loop', { position: { x: 100, y: 100 }, width: 400, height: 300 });
    const child = node('a', 'http_request', { parentId: 'L', position: { x: -20, y: 10 } });
    const fitted = fitLoopToChildren([loop, child], 'L', SIZE);
    const L = fitted.find((n) => n.id === 'L')!;
    const a = fitted.find((n) => n.id === 'a')!;
    // shift = left pad 12 - (-20) = 32; top pad 44 - 10 = 34
    assert.deepEqual(L.position, { x: 68, y: 66 });
    assert.deepEqual(a.position, { x: 12, y: 44 });
    assert.equal(L.width, 432);
    assert.equal(L.height, 334);
    // absolute position unchanged: 100 + -20 == 68 + 12, 100 + 10 == 66 + 44
    assert.equal(L.position.x + a.position.x, 80);
    assert.equal(L.position.y + a.position.y, 110);

    const inside = [loop, node('b', 'http_request', { parentId: 'L', position: { x: 50, y: 60 } })];
    assert.equal(fitLoopToChildren(inside, 'L', SIZE), inside);
  });

  it('prevents resizing a loop smaller than its children', () => {
    const nodes = [
      node('L', 'loop', { width: 600, height: 400 }),
      node('a', 'http_request', { parentId: 'L', position: { x: 300, y: 200 } }),
    ];
    assert.deepEqual(clampLoopSizeToChildren(nodes, 'L', { width: 320, height: 200 }, SIZE), {
      width: 412,
      height: 272,
    });
    assert.deepEqual(clampLoopSizeToChildren(nodes, 'L', { width: 900, height: 700 }, SIZE), {
      width: 900,
      height: 700,
    });
    // non-loop / childless nodes pass through
    assert.deepEqual(clampLoopSizeToChildren(nodes, 'a', { width: 10, height: 10 }, SIZE), {
      width: 10,
      height: 10,
    });
  });

  it('computes live drop hints for enter / keep / leave', () => {
    const loop = node('L', 'loop', { position: { x: 100, y: 100 }, width: 400, height: 300 });
    const free = node('a', 'http_request', { position: { x: 200, y: 150 } });
    const child = node('c', 'http_request', { parentId: 'L', position: { x: 600, y: 50 } });
    const nodes = [loop, free, child];
    assert.deepEqual(computeLoopDropHint(free, nodes, SIZE, false), { L: 'enter' });
    assert.deepEqual(computeLoopDropHint(child, nodes, SIZE, false), { L: 'keep' });
    assert.deepEqual(computeLoopDropHint(child, nodes, SIZE, true), { L: 'leave' });
    const childInside = { ...child, position: { x: 50, y: 60 } };
    assert.deepEqual(computeLoopDropHint(childInside, nodes, SIZE, true), { L: 'keep' });
    assert.equal(computeLoopDropHint(node('x', 'http_request', { position: { x: 2000, y: 0 } }), nodes, SIZE, false), null);
    assert.equal(computeLoopDropHint(loop, nodes, SIZE, false), null);
  });

  it('detects the Alt modifier on drag events', () => {
    assert.equal(isAltDragEvent({ altKey: true }), true);
    assert.equal(isAltDragEvent({ altKey: false }), false);
    assert.equal(isAltDragEvent(undefined), false);
    assert.equal(isAltDragEvent({}), false);
  });
});
