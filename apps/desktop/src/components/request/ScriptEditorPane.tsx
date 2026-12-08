import React, { useState } from 'react';
import type { HookTestResult } from '../../utils/hookRunner';
import { JavaScriptEditor } from '../common/JavaScriptEditor';
import {
  DECRYPT_RESPONSE_SNIPPET_CODE,
  ENCRYPT_BODY_SNIPPET_CODE,
  SIGN_QUERY_SNIPPET_CODE,
} from '../../utils/scriptCryptoSnippets';
import { CheckCircle, XCircle, AlertTriangle, Terminal, Check } from 'lucide-react';
import { ScriptDictionaryButton } from './ScriptDictionary';
import { ScriptChainList } from '../common/ScriptChainList';
import type { ScriptPhase, ScriptPriorities } from '@api-lab/api-types';
import {
  SCRIPT_PHASE_LABELS,
  normalizePriority,
  priorityInputText,
  scriptPhaseFromSubTab,
  type ScriptChains,
} from '../../utils/scriptChain';

export interface ScriptSnippet {
  title: string;
  description: string;
  code: string;
}

export const HTTP_PRE_SNIPPETS: ScriptSnippet[] = [
  {
    title: 'Set environment variable',
    description: 'Save key-value pair to environment',
    code: `pm.environment.set("API_KEY", "your-key-here");\n`,
  },
  {
    title: 'Set request header',
    description: 'Add or modify request header',
    code: `pm.request.headers["X-Request-ID"] = Date.now().toString();\n`,
  },
  {
    title: 'Generate timestamp',
    description: 'Save current timestamp to variable',
    code: `pm.environment.set("TIMESTAMP", Date.now());\n`,
  },
  {
    title: 'Generate UUID',
    description: 'Generate UUID v4 and save to environment',
    code: `pm.environment.set("UUID", crypto.randomUUID());\n`,
  },
  {
    title: 'Log message',
    description: 'Print message to script console',
    code: `console.log("Sending request to:", pm.request.url);\n`,
  },
  {
    title: 'Override method',
    description: 'Send with a different HTTP method',
    code: `pm.request.method = "POST";\n`,
  },
  {
    title: 'Override JSON body',
    description: 'Replace the body with a JSON object',
    code: `// Raw JSON whatever the current body type (form bodies included).\npm.request.body.update({\n  mode: "raw",\n  raw: JSON.stringify({\n    id: pm.variables.get("USER_ID"),\n    sentAt: new Date().toISOString(),\n  }),\n  options: { raw: { language: "json" } },\n});\n`,
  },
  {
    title: 'Form body (urlencoded)',
    description: 'Postman-style body.update to a form',
    code: `pm.request.body.update({\n  mode: "urlencoded",\n  urlencoded: [\n    { key: "grant_type", value: "client_credentials" },\n  ],\n});\n`,
  },
  {
    title: 'Resolve variables in body',
    description: 'pm.variables.replaceIn before transforming',
    code: `// The sender resolves {{vars}} after this script; resolve them now if you transform the body.
const resolved = pm.variables.replaceIn(pm.request.body.raw);
console.log(resolved);
`,
  },
  {
    title: 'Encrypt body (AES-GCM, shared key)',
    description: 'ENCRYPTION_KEY; body becomes { iv, data }',
    code: ENCRYPT_BODY_SNIPPET_CODE,
  },
  {
    title: 'Sign query string (HMAC-SHA256)',
    description: 'SIGNING_SECRET; adds ts and sig params',
    code: SIGN_QUERY_SNIPPET_CODE,
  },
  {
    title: 'Upsert / remove header',
    description: 'Case-insensitive header helpers',
    code: `pm.request.headers.upsert({ key: "Accept", value: "application/json" });\npm.request.headers.remove("X-Debug");\n`,
  },
];

export const HTTP_BEFORE_RESPONSE_SNIPPETS: ScriptSnippet[] = [
  {
    title: 'Decrypt response (AES-GCM)',
    description: 'Opens { iv, data } envelopes; key from pm.context',
    code: DECRYPT_RESPONSE_SNIPPET_CODE,
  },
  {
    title: 'Mask a JSON field',
    description: 'Hide a value before it is shown',
    code: `const data = pm.response.json();\nif (data && data.token) data.token = "***";\npm.response.body = data;\n`,
  },
  {
    title: 'Replace body',
    description: 'Set the response body text',
    code: `pm.response.setBody(JSON.stringify({ ok: true }));\n`,
  },
  {
    title: 'Set response header',
    description: 'Add or replace a response header',
    code: `pm.response.headers.upsert({ key: "X-Processed-By", value: "api-lab" });\n`,
  },
  {
    title: 'Remove response header',
    description: 'Drop a header (case-insensitive)',
    code: `pm.response.headers.remove("Set-Cookie");\n`,
  },
  {
    title: 'Status code: 200 OK',
    description: 'Tests here merge with Post-response',
    code: `pm.test("Status code is 200", () => {\n  pm.expect(pm.response.code).to.equal(200);\n});\n`,
  },
];

export const HTTP_POST_SNIPPETS: ScriptSnippet[] = [
  {
    title: 'Status code: 200 OK',
    description: 'Assert status code is 200',
    code: `pm.test("Status code is 200", () => {\n  pm.expect(pm.response.code).to.equal(200);\n});\n`,
  },
  {
    title: 'Save token from JSON',
    description: 'Extract token property to environment',
    code: `const data = pm.response.json();\nif (data && data.token) {\n  pm.environment.set("AUTH_TOKEN", data.token);\n}\n`,
  },
  {
    title: 'Response time < 500ms',
    description: 'Assert latency threshold',
    code: `pm.test("Response time is under 500ms", () => {\n  pm.expect(pm.response.responseTime).to.be.below(500);\n});\n`,
  },
  {
    title: 'Check JSON field',
    description: 'Verify field value in JSON body',
    code: `const data = pm.response.json();\npm.test("Success is true", () => {\n  pm.expect(data.success).to.equal(true);\n});\n`,
  },
];

export const GRPC_PRE_SNIPPETS: ScriptSnippet[] = [
  {
    title: 'Set metadata',
    description: 'Attach authorization metadata',
    code: `pm.request.metadata["authorization"] = "Bearer " + (pm.variables.get("TOKEN") || "");\n`,
  },
  {
    title: 'Set payload field',
    description: 'Inject variable into request payload',
    code: `pm.request.payload["client_id"] = "client_" + Date.now();\n`,
  },
  {
    title: 'Set environment variable',
    description: 'Save key-value pair to environment',
    code: `pm.environment.set("REQ_ID", "req_" + Date.now());\n`,
  },
  {
    title: 'Generate UUID',
    description: 'Generate UUID v4 and save to environment',
    code: `pm.environment.set("UUID", crypto.randomUUID());\n`,
  },
  {
    title: 'Log method call',
    description: 'Print call to script console',
    code: `console.log("Invoking:", pm.request.service + "/" + pm.request.method);\n`,
  },
  {
    title: 'Replace payload',
    description: 'Send a different request message',
    code: `pm.request.payload = {\n  ...pm.request.payload,\n  request_id: crypto.randomUUID(),\n};\n`,
  },
  {
    title: 'Upsert / remove metadata',
    description: 'Case-insensitive metadata helpers',
    code: `pm.request.metadata.upsert({ key: "x-trace-id", value: crypto.randomUUID() });\npm.request.metadata.remove("x-debug");\n`,
  },
];

export const GRPC_BEFORE_RESPONSE_SNIPPETS: ScriptSnippet[] = [
  {
    title: 'Mask a response field',
    description: 'Hide a value before it is shown',
    code: `const body = pm.response.json();\nif (body?.details?.token) body.details.token = "***";\npm.response.body = body;\n`,
  },
  {
    title: 'Replace body',
    description: 'Set the response message',
    code: `pm.response.setBody({ ok: true });\n`,
  },
  {
    title: 'Set response metadata',
    description: 'Add or replace a metadata entry',
    code: `pm.response.metadata.upsert({ key: "x-processed-by", value: "api-lab" });\n`,
  },
  {
    title: 'Status code is 0 (OK)',
    description: 'Tests here merge with Post-response',
    code: `pm.test("Status code is 0 (OK)", () => {\n  pm.expect(pm.response.code).to.equal(0);\n});\n`,
  },
];

export const GRPC_POST_SNIPPETS: ScriptSnippet[] = [
  {
    title: 'Status code is 0 (OK)',
    description: 'Verify gRPC status code is 0',
    code: `pm.test("Status code is 0 (OK)", () => {\n  pm.expect(pm.response.code).to.equal(0);\n});\n`,
  },
  {
    title: 'Save token from response',
    description: 'Extract token from response details',
    code: `const body = pm.response.json();\nif (body?.details?.token) {\n  pm.environment.set("GRPC_TOKEN", body.details.token);\n}\n`,
  },
  {
    title: 'Check response object',
    description: 'Verify response body exists',
    code: `const body = pm.response.json();\npm.test("Response is valid object", () => {\n  pm.expect(body).to.be.an("object");\n});\n`,
  },
  {
    title: 'Response time < 500ms',
    description: 'Assert latency threshold',
    code: `pm.test("Latency is under 500ms", () => {\n  pm.expect(pm.response.responseTime).to.be.below(500);\n});\n`,
  },
];

/** Script phases shown as sub-tabs, in run order. */
export type ScriptSubTab = 'pre' | 'before-response' | 'post';

export const SCRIPT_SUB_TABS: { id: ScriptSubTab; label: string; placeholder: string }[] = [
  { id: 'pre', label: 'Pre-request', placeholder: '// Runs before the request is sent; may override method, url, body and headers' },
  {
    id: 'before-response',
    label: 'Before Response',
    placeholder: '// Runs when the response arrives, before it is shown; may rewrite pm.response body and headers',
  },
  { id: 'post', label: 'Post-response', placeholder: '// Add tests or response handlers (pm.test, pm.response)' },
];

/** Snippet list for a protocol + phase (pure, for tests). */
export function getScriptSnippets(protocol: 'http' | 'grpc', tab: ScriptSubTab): ScriptSnippet[] {
  if (protocol === 'http') {
    return tab === 'pre' ? HTTP_PRE_SNIPPETS : tab === 'before-response' ? HTTP_BEFORE_RESPONSE_SNIPPETS : HTTP_POST_SNIPPETS;
  }
  return tab === 'pre' ? GRPC_PRE_SNIPPETS : tab === 'before-response' ? GRPC_BEFORE_RESPONSE_SNIPPETS : GRPC_POST_SNIPPETS;
}

interface ScriptEditorPaneProps {
  protocol: 'http' | 'grpc';
  activeSubTab: ScriptSubTab;
  onSubTabChange: (tab: ScriptSubTab) => void;
  preScript: string;
  onPreScriptChange: (val: string) => void;
  beforeResponseScript: string;
  onBeforeResponseScriptChange: (val: string) => void;
  postScript: string;
  onPostScriptChange: (val: string) => void;
  /** This request's priority per phase in the global-script chain (endpoint config `script_priorities`). */
  priorities?: ScriptPriorities;
  onPriorityChange?: (phase: ScriptPhase, value: number) => void;
  /** Resolved chain per phase (collection, folders, this request), shown as the execution order. */
  chains?: ScriptChains;
  tests: HookTestResult[];
  logs: string[];
}

export const ScriptEditorPane: React.FC<ScriptEditorPaneProps> = ({
  protocol,
  activeSubTab,
  onSubTabChange,
  preScript,
  onPreScriptChange,
  beforeResponseScript,
  onBeforeResponseScriptChange,
  postScript,
  onPostScriptChange,
  priorities,
  onPriorityChange,
  chains,
  tests,
  logs,
}) => {
  const [copiedSnippetIdx, setCopiedSnippetIdx] = useState<number | null>(null);
  const [priorityDrafts, setPriorityDrafts] = useState<Partial<Record<ScriptPhase, string>>>({});
  const phase = scriptPhaseFromSubTab(activeSubTab);
  const chain = chains?.[phase];

  const snippets = getScriptSnippets(protocol, activeSubTab);
  const activeTabMeta = SCRIPT_SUB_TABS.find((t) => t.id === activeSubTab) ?? SCRIPT_SUB_TABS[0];

  const currentScript =
    activeSubTab === 'pre' ? preScript : activeSubTab === 'before-response' ? beforeResponseScript : postScript;
  const setScript =
    activeSubTab === 'pre'
      ? onPreScriptChange
      : activeSubTab === 'before-response'
      ? onBeforeResponseScriptChange
      : onPostScriptChange;

  function handleInsertSnippet(snippet: ScriptSnippet, idx: number) {
    const existing = currentScript.trim();
    const updated = existing ? `${existing}\n\n${snippet.code}` : snippet.code;
    setScript(updated);
    setCopiedSnippetIdx(idx);
    setTimeout(() => setCopiedSnippetIdx(null), 1500);
  }

  return (
    <div className="h-full flex flex-col space-y-2.5">
      {/* Top Simple Sub-tab Switcher */}
      <div className="flex items-center gap-1 border-b border-zinc-800/80 pb-2 select-none flex-shrink-0">
        {SCRIPT_SUB_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => onSubTabChange(tab.id)}
            className={`px-3 py-1 rounded text-xs font-medium transition ${
              activeSubTab === tab.id
                ? 'bg-zinc-800 text-zinc-100 font-semibold shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/60'
            }`}
          >
            {tab.label}
          </button>
        ))}
        {onPriorityChange && (
          <label
            className="ml-auto flex items-center gap-1.5 text-[11px] text-zinc-400"
            title="Priority of this request's script in the chain. Whole number, negative allowed; higher runs first. Ties: collection, folders, then this request."
          >
            Priority
            <input
              type="number"
              step="1"
              placeholder="0"
              aria-label={`${SCRIPT_PHASE_LABELS[phase]} priority`}
              value={priorityInputText(priorityDrafts[phase], priorities?.[phase])}
              onChange={(e) => {
                const text = e.target.value;
                setPriorityDrafts((prev) => ({ ...prev, [phase]: text }));
                onPriorityChange(phase, normalizePriority(text));
              }}
              className="w-14 bg-zinc-900 border border-zinc-800 rounded px-1.5 py-0.5 font-mono text-xs text-zinc-200 focus:border-primary focus:outline-none"
            />
          </label>
        )}
        <ScriptDictionaryButton protocol={protocol} className={onPriorityChange ? '' : 'ml-auto'} />
      </div>

      {/* Main Split: Left Editor, Right Snippets */}
      <div className="flex-1 flex gap-3 min-h-0 overflow-hidden">
        {/* Left: Code Editor + Test Results / Logs */}
        <div className="flex-1 flex flex-col min-h-0 min-w-0">
          <div className="flex-1 min-h-[160px] overflow-hidden">
            <JavaScriptEditor
              key={activeSubTab}
              value={currentScript}
              onChange={setScript}
              completionContext={`${protocol}-${activeSubTab}`}
              placeholder={activeTabMeta.placeholder}
            />
          </div>

          {/* Test Results & Logs Output */}
          {(tests.length > 0 || logs.length > 0) && (
            <div className="mt-2 p-2.5 bg-zinc-900/80 border border-zinc-800 rounded space-y-2 max-h-36 overflow-y-auto font-mono text-xs flex-shrink-0">
              {tests.length > 0 && (
                <div>
                  <span className="text-[11px] font-semibold text-zinc-300 block mb-1">
                    Test Results:
                  </span>
                  <div className="space-y-1">
                    {tests.map((t, idx) => (
                      <div key={idx} className="flex items-center gap-1.5">
                        {t.status === 'warn' ? (
                          <AlertTriangle size={13} className="text-amber-400 flex-shrink-0" />
                        ) : t.passed ? (
                          <CheckCircle size={13} className="text-emerald-400 flex-shrink-0" />
                        ) : (
                          <XCircle size={13} className="text-rose-400 flex-shrink-0" />
                        )}
                        <span
                          className={
                            t.status === 'warn'
                              ? 'text-amber-300'
                              : t.passed
                              ? 'text-zinc-200'
                              : 'text-rose-300'
                          }
                        >
                          {t.name}
                        </span>
                        {t.warning && (
                          <span className="text-[10px] text-amber-400 ml-1">
                            ({t.warning})
                          </span>
                        )}
                        {t.error && (
                          <span className="text-[10px] text-rose-400 ml-1">
                            ({t.error})
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {logs.length > 0 && (
                <div>
                  <span className="text-[11px] font-semibold text-zinc-400 flex items-center gap-1 mb-1">
                    <Terminal size={11} /> Logs:
                  </span>
                  <div className="bg-zinc-950 p-2 rounded text-[11px] text-zinc-300 space-y-0.5">
                    {logs.map((log, idx) => (
                      <div key={idx} className="break-all">
                        {log}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right: Snippets Pane */}
        <aside className="w-56 md:w-64 border-l border-zinc-800/80 pl-3 flex flex-col flex-shrink-0 select-none overflow-y-auto">
          {chain && (
            <div className="pb-2 border-b border-zinc-800/80 mb-2">
              <h4 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 mb-1">
                Execution order
              </h4>
              {chain.length === 0 ? (
                <p className="text-[10px] text-zinc-500">No {SCRIPT_PHASE_LABELS[phase]} scripts.</p>
              ) : (
                <ScriptChainList
                  chain={chain}
                  isHighlighted={(item) => item.sourceType === 'request'}
                  highlightLabel="this"
                />
              )}
            </div>
          )}
          <div className="pb-2 border-b border-zinc-800/80 mb-2">
            <h4 className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
              Snippets
            </h4>
            <p className="text-[10px] text-zinc-500">Click to append to script</p>
          </div>

          <div className="space-y-1 overflow-y-auto pr-1">
            {snippets.map((snip, idx) => (
              <button
                key={snip.title}
                type="button"
                onClick={() => handleInsertSnippet(snip, idx)}
                className="w-full text-left p-2 rounded-md hover:bg-zinc-900 border border-transparent hover:border-zinc-800/80 transition group"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-zinc-300 group-hover:text-white truncate">
                    {snip.title}
                  </span>
                  {copiedSnippetIdx === idx && (
                    <Check size={11} className="text-emerald-400 flex-shrink-0 ml-1" />
                  )}
                </div>
                <p className="text-[10px] text-zinc-500 truncate mt-0.5">
                  {snip.description}
                </p>
              </button>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
};
