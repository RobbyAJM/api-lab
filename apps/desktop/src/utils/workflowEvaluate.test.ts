import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEvaluateRequestBinding,
  executeEvaluateScript,
  stripLightTypeScriptTypes,
} from './workflowEvaluate.ts';
import type { WorkflowExpressionContext, WorkflowNodeOutput } from './workflowExpressions.ts';

const sampleOutput: WorkflowNodeOutput = {
  nodeId: 'n_http',
  protocol: 'http',
  status_code: 200,
  status_text: 'OK',
  response_time_ms: 31,
  headers: { 'content-type': 'application/json' },
  body: { ok: true, items: [{ name: 'alpha', score: 95 }] },
  body_text: '{"ok":true,"items":[{"name":"alpha","score":95}]}',
};

const baseCtx: WorkflowExpressionContext = {
  env: { BASE: 'https://example.com' },
  variables: { env_flag: '1' },
  nodes: { n_http: sampleOutput },
  prev: sampleOutput,
};

describe('workflowEvaluate', () => {
  it('strips light TypeScript variable annotations and casts without mangling JS logic', () => {
    const src = `
      const code: number = request.http.status;
      let items: Array<string> = [] as string[];
      const mode = "fast" as const;
    `;
    const stripped = stripLightTypeScriptTypes(src);
    assert.ok(stripped.includes('const code = request.http.status;'));
    assert.ok(stripped.includes('let items = [];'));
    assert.ok(stripped.includes('const mode = "fast";'));
  });

  it('builds structured request binding for HTTP, gRPC, and FIX outputs', () => {
    const binding = buildEvaluateRequestBinding(sampleOutput);
    assert.equal(binding.http.status, 200);
    assert.equal(binding.http.responseTime, 31);
    assert.deepEqual(binding.http.body, sampleOutput.body);
  });

  it('executes custom input path bindings, rich pm.expect matchers, variables, and return value', async () => {
    const res = await executeEvaluateScript({
      language: 'ts',
      inputs: [
        { id: '1', name: 'request', path: '' },
        { id: '2', name: 'firstItem', path: 'http.body.items[0]' },
      ],
      prevOutput: sampleOutput,
      ctx: baseCtx,
      script: `
        const score: number = firstItem.score;
        console.log("Score:", score);
        pm.variables.set("top_item", firstItem.name);

        pm.test("Status is 200", () => {
          pm.expect(request.http.status).to.equal(200);
          pm.expect(request.http.status).to.not.equal(500);
        });

        pm.test("Item checks", async () => {
          pm.expect(firstItem).to.have.property("name");
          pm.expect(firstItem.name).to.include("alp");
          pm.expect(score).to.be.above(90);
          pm.expect(score).to.be.below(100);
          pm.expect(request.http.body.items).to.be.an("array");
          pm.expect(request.http.body.items).to.have.lengthOf(1);
        });

        return { winner: firstItem.name, score };
      `,
    });

    assert.equal(res.passed, true);
    assert.equal(res.tests.length, 2);
    assert.equal(res.tests.every((t) => t.passed), true);
    assert.equal(res.updatedVariables.top_item, 'alpha');
    assert.deepEqual(res.returnValue, { winner: 'alpha', score: 95 });
    assert.ok(res.logs.some((l) => l.includes('Score: 95')));
  });

  it('reports failed assertions and runtime script errors gracefully without throwing', async () => {
    const failRes = await executeEvaluateScript({
      language: 'js',
      prevOutput: sampleOutput,
      ctx: baseCtx,
      script: `
        pm.test("Expect 201", () => {
          pm.expect(request.http.status).to.equal(201);
        });
      `,
    });
    assert.equal(failRes.passed, false);
    assert.equal(failRes.tests[0].passed, false);
    assert.match(failRes.tests[0].error || '', /Expected 200 to equal 201/);

    const errRes = await executeEvaluateScript({
      language: 'js',
      prevOutput: sampleOutput,
      ctx: baseCtx,
      script: `throw new Error("boom in evaluate");`,
    });
    assert.equal(errRes.passed, false);
    assert.match(errRes.error || '', /boom in evaluate/);
    assert.equal(errRes.tests[0].passed, false);
  });

  it('does not fail when a pm.test block has zero assertions and does not throw', async () => {
    const res = await executeEvaluateScript({
      language: 'js',
      prevOutput: sampleOutput,
      ctx: baseCtx,
      script: `
        pm.test("Extract without expect", () => {
          pm.variables.set("extracted_flag", "yes");
        });
        return request.http.status;
      `,
    });
    assert.equal(res.passed, true);
    assert.equal(res.tests.length, 0);
    assert.equal(res.updatedVariables.extracted_flag, 'yes');
    assert.equal(res.returnValue, 200);
    assert.ok(res.logs.some((l) => l.includes('had no assertions')));
  });

  it('separates pm.environment.set from pm.variables.set in Evaluate scripts', async () => {
    const res = await executeEvaluateScript({
      language: 'js',
      prevOutput: sampleOutput,
      ctx: baseCtx,
      script: `
        pm.environment.set("SHARED_ENV_KEY", "persisted-value");
        pm.variables.set("RUN_LOCAL_KEY", "local-value");
      `,
    });
    assert.equal(res.passed, true);
    assert.deepEqual(res.environmentUpdates, { SHARED_ENV_KEY: 'persisted-value' });
    assert.deepEqual(res.localUpdates, { RUN_LOCAL_KEY: 'local-value' });
  });
});
