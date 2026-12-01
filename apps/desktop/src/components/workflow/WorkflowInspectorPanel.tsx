import React, { useState } from 'react';
import type {
  WorkflowAssertionOperator,
  WorkflowAssertionRule,
  WorkflowDefinition,
  WorkflowExtractorRule,
  WorkflowFileMeta,
  WorkflowMultipartFileBinding,
  WorkflowNode,
  WorkflowNodeData,
  WorkspaceEndpointSummary,
} from '@api-lab/api-types';
import {
  CheckCircle2,
  ExternalLink,
  Plus,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { WorkflowNodeLiveState } from '../../store/useWorkflowRunStore';
import { VariableInput } from '../common/VariableInput';
import { JavaScriptEditor } from '../common/JavaScriptEditor';
import {
  createWorkflowId,
  formatEndpointSummaryTarget,
  formatFileSize,
} from '../../utils/workflowSchema';

const ASSERTION_OPERATORS: Array<{ value: WorkflowAssertionOperator; label: string }> = [
  { value: 'equals', label: 'equals (==)' },
  { value: 'not_equals', label: 'not equals (!=)' },
  { value: 'contains', label: 'contains' },
  { value: 'not_contains', label: 'not contains' },
  { value: 'matches_regex', label: 'matches regex' },
  { value: 'gt', label: '>' },
  { value: 'gte', label: '>=' },
  { value: 'lt', label: '<' },
  { value: 'lte', label: '<=' },
  { value: 'exists', label: 'exists' },
  { value: 'not_exists', label: 'not exists' },
  { value: 'is_empty', label: 'is empty' },
  { value: 'not_empty', label: 'not empty' },
  { value: 'type_is', label: 'type is' },
  { value: 'in_list', label: 'in list' },
  { value: 'length_eq', label: 'length ==' },
  { value: 'length_gt', label: 'length >' },
];

interface WorkflowInspectorPanelProps {
  workflowDescription: string;
  definition: WorkflowDefinition;
  selectedNode: WorkflowNode | null;
  liveState?: WorkflowNodeLiveState;
  workspaceEndpoints: WorkspaceEndpointSummary[];
  workflowFiles: WorkflowFileMeta[];
  activeVariables: Record<string, string>;
  onUpdateDescription: (description: string) => void;
  onUpdateDefinition: (updater: (prev: WorkflowDefinition) => WorkflowDefinition) => void;
  onUpdateNodeData: (nodeId: string, patch: Partial<WorkflowNodeData>) => void;
  onDeleteNode: (nodeId: string) => void;
  onOpenEndpointInTab: (endpoint: WorkspaceEndpointSummary) => void;
  onOpenFilesDrawer: () => void;
}

export const WorkflowInspectorPanel: React.FC<WorkflowInspectorPanelProps> = ({
  workflowDescription,
  definition,
  selectedNode,
  liveState,
  workspaceEndpoints,
  workflowFiles,
  activeVariables,
  onUpdateDescription,
  onUpdateDefinition,
  onUpdateNodeData,
  onDeleteNode,
  onOpenEndpointInTab,
  onOpenFilesDrawer,
}) => {
  const [tab, setTab] = useState<'config' | 'overrides' | 'extract' | 'assert' | 'output'>('config');

  if (!selectedNode) {
    const wfVars = definition.variables || [];
    const animateEdges = definition.settings?.animate_edges !== false;
    const stopOnFailure = definition.settings?.stop_on_failure !== false;

    return (
      <div className="w-[348px] border-l border-zinc-800/80 bg-zinc-950 flex flex-col h-full flex-shrink-0 overflow-y-auto">
        <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between flex-shrink-0">
          <span className="text-xs font-semibold text-zinc-100">Workflow Settings</span>
          <span className="text-[10px] font-mono text-zinc-500">
            {definition.nodes.length} nodes · {definition.edges.length} edges
          </span>
        </div>

        <div className="p-3 space-y-4 text-xs">
          <div className="space-y-1">
            <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Description
            </label>
            <textarea
              value={workflowDescription}
              onChange={(e) => onUpdateDescription(e.target.value)}
              rows={2}
              placeholder="Describe what this workflow automates or tests..."
              className="w-full bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-zinc-700 resize-none"
            />
          </div>

          <div className="space-y-2 border-t border-zinc-800/70 pt-3">
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-zinc-300">Stop test run on first failure</span>
              <input
                type="checkbox"
                checked={stopOnFailure}
                onChange={(e) =>
                  onUpdateDefinition((prev) => ({
                    ...prev,
                    settings: { ...prev.settings, stop_on_failure: e.target.checked },
                  }))
                }
                className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
              />
            </label>
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-zinc-300">Live dotted edge animation</span>
              <input
                type="checkbox"
                checked={animateEdges}
                onChange={(e) =>
                  onUpdateDefinition((prev) => ({
                    ...prev,
                    settings: { ...prev.settings, animate_edges: e.target.checked },
                  }))
                }
                className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
              />
            </label>
          </div>

          {/* Workflow-level variables */}
          <div className="space-y-2 border-t border-zinc-800/70 pt-3">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Workflow Variables
              </span>
              <button
                type="button"
                onClick={() =>
                  onUpdateDefinition((prev) => ({
                    ...prev,
                    variables: [
                      ...(prev.variables || []),
                      { id: createWorkflowId('var'), key: '', value: '', enabled: true },
                    ],
                  }))
                }
                className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
              >
                <Plus size={10} />
                Add
              </button>
            </div>
            {wfVars.length === 0 ? (
              <p className="text-[11px] text-zinc-500">
                Variables defined here override workspace environment variables during runs.
              </p>
            ) : (
              <div className="space-y-1.5">
                {wfVars.map((v, idx) => (
                  <div key={v.id} className="flex items-center gap-1">
                    <input
                      value={v.key}
                      onChange={(e) =>
                        onUpdateDefinition((prev) => ({
                          ...prev,
                          variables: (prev.variables || []).map((item, i) =>
                            i === idx ? { ...item, key: e.target.value } : item
                          ),
                        }))
                      }
                      placeholder="key"
                      className="w-28 bg-zinc-900 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                    />
                    <input
                      value={v.value}
                      onChange={(e) =>
                        onUpdateDefinition((prev) => ({
                          ...prev,
                          variables: (prev.variables || []).map((item, i) =>
                            i === idx ? { ...item, value: e.target.value } : item
                          ),
                        }))
                      }
                      placeholder="value"
                      className="flex-1 min-w-0 bg-zinc-900 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateDefinition((prev) => ({
                          ...prev,
                          variables: (prev.variables || []).filter((_, i) => i !== idx),
                        }))
                      }
                      className="p-1 text-zinc-500 hover:text-red-400"
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="border-t border-zinc-800/70 pt-3 flex items-center justify-between">
            <span className="text-[11px] text-zinc-400">
              Stored DB Files: <strong className="text-zinc-200 font-mono">{workflowFiles.length}</strong>
            </span>
            <button
              type="button"
              onClick={onOpenFilesDrawer}
              className="px-2 py-1 rounded text-[11px] bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 transition"
            >
              Manage Files
            </button>
          </div>
        </div>
      </div>
    );
  }

  const node = selectedNode;
  const data = node.data;
  const isEndpointNode =
    node.type === 'http_request' ||
    node.type === 'grpc_unary' ||
    node.type === 'grpc_stream' ||
    node.type === 'fix_session';
  const isListenerNode = node.type === 'grpc_stream' || node.type === 'fix_session';
  const boundEndpoint = workspaceEndpoints.find((ep) => ep.id === data.endpoint_id);
  const matchingEndpoints = workspaceEndpoints.filter((ep) => {
    if (node.type === 'http_request') return ep.protocol === 'http';
    if (node.type === 'fix_session') return ep.protocol === 'fix';
    if (node.type === 'grpc_unary') {
      return ep.protocol === 'grpc' && (ep.config?.stream_type || 'unary') === 'unary';
    }
    if (node.type === 'grpc_stream') {
      return ep.protocol === 'grpc' && (ep.config?.stream_type || 'unary') !== 'unary';
    }
    return false;
  });

  const fixNodes = definition.nodes.filter((n) => n.type === 'fix_session');

  const updateRules = (field: 'rules' | 'match_rules', next: WorkflowAssertionRule[]) => {
    onUpdateNodeData(node.id, { [field]: next });
  };

  const updateExtractors = (next: WorkflowExtractorRule[]) => {
    onUpdateNodeData(node.id, { extractors: next });
  };

  const updateMultipartBindings = (next: WorkflowMultipartFileBinding[]) => {
    onUpdateNodeData(node.id, { multipart_bindings: next });
  };

  const targetPlaceholder =
    node.type === 'fix_session'
      ? 'tag.55 / tag.270 / msg_type'
      : node.type === 'grpc_unary' || node.type === 'grpc_stream'
      ? 'status_code / body.field'
      : 'status_code / body.json.id';

  const renderRulesEditor = (
    field: 'rules' | 'match_rules',
    heading: string,
    emptyText: string
  ) => {
    const list = (data[field] || []) as WorkflowAssertionRule[];
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            {heading}
          </span>
          <button
            type="button"
            onClick={() =>
              updateRules(field, [
                ...list,
                {
                  id: createWorkflowId('rule'),
                  name: '',
                  enabled: true,
                  target: node.type === 'fix_session' ? 'tag.55' : 'status_code',
                  operator: 'equals',
                  expected: node.type === 'fix_session' ? 'XAUUSD' : '200',
                },
              ])
            }
            className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
          >
            <Plus size={10} />
            Add Rule
          </button>
        </div>

        {list.length === 0 ? (
          <p className="text-[11px] text-zinc-500">{emptyText}</p>
        ) : (
          <div className="space-y-2">
            {list.map((rule, idx) => (
              <div
                key={rule.id}
                className="p-2 rounded border border-zinc-800/80 bg-zinc-900/50 space-y-1.5"
              >
                <div className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={rule.enabled !== false}
                    onChange={(e) =>
                      updateRules(
                        field,
                        list.map((r, i) => (i === idx ? { ...r, enabled: e.target.checked } : r))
                      )
                    }
                    className="rounded border-zinc-700 bg-zinc-950 accent-amber-500"
                  />
                  <input
                    value={rule.name || ''}
                    onChange={(e) =>
                      updateRules(
                        field,
                        list.map((r, i) => (i === idx ? { ...r, name: e.target.value } : r))
                      )
                    }
                    placeholder="Rule label (optional)"
                    className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded px-2 py-0.5 text-[11px] text-zinc-200 focus:outline-none focus:border-zinc-700"
                  />
                  <button
                    type="button"
                    onClick={() => updateRules(field, list.filter((_, i) => i !== idx))}
                    className="p-0.5 text-zinc-500 hover:text-red-400"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>

                <input
                  value={rule.target}
                  onChange={(e) =>
                    updateRules(
                      field,
                      list.map((r, i) => (i === idx ? { ...r, target: e.target.value } : r))
                    )
                  }
                  placeholder={targetPlaceholder}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                />

                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    value={rule.operator}
                    onChange={(e) =>
                      updateRules(
                        field,
                        list.map((r, i) =>
                          i === idx
                            ? { ...r, operator: e.target.value as WorkflowAssertionOperator }
                            : r
                        )
                      )
                    }
                    className="bg-zinc-950 border border-zinc-800 rounded px-1.5 py-1 text-[11px] font-mono text-zinc-200 focus:outline-none"
                  >
                    {ASSERTION_OPERATORS.map((op) => (
                      <option key={op.value} value={op.value}>
                        {op.label}
                      </option>
                    ))}
                  </select>
                  <div className="bg-zinc-950 border border-zinc-800 rounded h-7 flex items-center">
                    <VariableInput
                      value={rule.expected ?? ''}
                      onChange={(val) =>
                        updateRules(
                          field,
                          list.map((r, i) => (i === idx ? { ...r, expected: val } : r))
                        )
                      }
                      variables={activeVariables}
                      placeholder="expected / {{var}}"
                      className="w-full h-full text-[11px] font-mono"
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="w-[348px] border-l border-zinc-800/80 bg-zinc-950 flex flex-col h-full flex-shrink-0">
      {/* Node Header */}
      <div className="h-9 px-3 border-b border-zinc-800/80 flex items-center justify-between gap-2 flex-shrink-0">
        <span className="text-xs font-semibold text-zinc-100 truncate">{data.label}</span>
        <button
          type="button"
          onClick={() => onDeleteNode(node.id)}
          className="p-1 rounded text-zinc-500 hover:text-red-400 hover:bg-zinc-900 transition"
          title="Delete node"
        >
          <Trash2 size={13} />
        </button>
      </div>

      {/* Inspector Tabs */}
      <div className="flex items-center border-b border-zinc-800/80 bg-zinc-950 px-1.5 flex-shrink-0 overflow-x-auto scrollbar-none">
        {(
          [
            { id: 'config', label: 'Config', show: true },
            { id: 'overrides', label: 'Overrides', show: node.type === 'http_request' || node.type === 'grpc_unary' || node.type === 'grpc_stream' },
            { id: 'extract', label: 'Extract', show: isEndpointNode || node.type === 'transform' },
            { id: 'assert', label: 'Assert', show: isEndpointNode || node.type === 'assert' || node.type === 'condition' },
            { id: 'output', label: 'Output', show: true },
          ] as const
        )
          .filter((t) => t.show)
          .map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`px-2 py-1.5 text-[11px] font-medium border-b-2 transition whitespace-nowrap ${
                tab === t.id
                  ? 'border-b-primary text-zinc-100'
                  : 'border-b-transparent text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {t.label}
            </button>
          ))}
      </div>

      {/* Inspector Body */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3.5 text-xs min-h-0">
        {tab === 'config' && (
          <>
            <div className="space-y-1">
              <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Node Label
              </label>
              <input
                value={data.label}
                onChange={(e) => onUpdateNodeData(node.id, { label: e.target.value })}
                className="w-full bg-zinc-900 border border-zinc-800 rounded px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:border-zinc-700"
              />
            </div>

            {isEndpointNode && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Workspace Endpoint
                  </label>
                  {boundEndpoint && (
                    <button
                      type="button"
                      onClick={() => onOpenEndpointInTab(boundEndpoint)}
                      className="flex items-center gap-1 text-[10px] text-primary hover:underline"
                    >
                      <span>Open Tab</span>
                      <ExternalLink size={10} />
                    </button>
                  )}
                </div>
                <select
                  value={data.endpoint_id || ''}
                  onChange={(e) => {
                    const ep = matchingEndpoints.find((item) => item.id === e.target.value);
                    if (!ep) return;
                    onUpdateNodeData(node.id, {
                      endpoint_id: ep.id,
                      endpoint_name: ep.name,
                      endpoint_protocol: ep.protocol,
                      endpoint_method:
                        ep.protocol === 'http'
                          ? (ep.config?.method || 'GET').toUpperCase()
                          : ep.protocol === 'fix'
                          ? 'FIX'
                          : node.type === 'grpc_stream'
                          ? 'STREAM'
                          : 'gRPC',
                      endpoint_target: formatEndpointSummaryTarget(ep),
                    });
                  }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1.5 text-xs font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                >
                  <option value="">Select endpoint in this workspace...</option>
                  {matchingEndpoints.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      [{ep.collection_name}] {ep.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Stream & FIX Listener Options */}
            {isListenerNode && (
              <div className="space-y-3 border-t border-zinc-800/70 pt-3">
                {node.type === 'fix_session' && (
                  <>
                    <div className="space-y-1">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                        On-Logon FIX Message(s) (one per line)
                      </label>
                      <textarea
                        rows={2}
                        value={(data.on_logon_messages || []).join('\n')}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            on_logon_messages: e.target.value
                              .split('\n')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          })
                        }
                        placeholder="35=V|262=MD-1|263=1|55=XAUUSD"
                        className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1.5 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                      />
                    </div>
                    <label className="flex items-center justify-between gap-2 cursor-pointer">
                      <span className="text-zinc-300 text-[11px]">Include FIX Admin messages (35=0/A/5)</span>
                      <input
                        type="checkbox"
                        checked={Boolean(data.include_admin_messages)}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, { include_admin_messages: e.target.checked })
                        }
                        className="rounded border-zinc-700 bg-zinc-900 accent-amber-500"
                      />
                    </label>
                  </>
                )}

                {renderRulesEditor(
                  'match_rules',
                  'Incoming Trigger Filter',
                  'No filter rules — every incoming message triggers downstream nodes.'
                )}

                <div className="space-y-2 border-t border-zinc-800/70 pt-3">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Rate &amp; Test Mode Guards
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">Throttle (ms)</label>
                      <input
                        type="number"
                        min={0}
                        value={data.rate_guard?.throttle_ms ?? 0}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            rate_guard: {
                              ...data.rate_guard,
                              throttle_ms: Math.max(0, Number(e.target.value) || 0),
                            },
                          })
                        }
                        className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">Max Concurrency</label>
                      <input
                        type="number"
                        min={1}
                        value={data.rate_guard?.max_concurrency ?? 2}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            rate_guard: {
                              ...data.rate_guard,
                              max_concurrency: Math.max(1, Number(e.target.value) || 1),
                            },
                          })
                        }
                        className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">Test Expect Msgs</label>
                      <input
                        type="number"
                        min={1}
                        value={data.test_expect_count ?? 1}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            test_expect_count: Math.max(1, Number(e.target.value) || 1),
                          })
                        }
                        className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-zinc-400 mb-0.5">Test Timeout (ms)</label>
                      <input
                        type="number"
                        min={500}
                        step={500}
                        value={data.test_timeout_ms ?? 15000}
                        onChange={(e) =>
                          onUpdateNodeData(node.id, {
                            test_timeout_ms: Math.max(500, Number(e.target.value) || 15000),
                          })
                        }
                        className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* FIX Send Config */}
            {node.type === 'fix_send' && (
              <div className="space-y-2.5 border-t border-zinc-800/70 pt-3">
                <div>
                  <label className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1">
                    Target FIX Session Node
                  </label>
                  <select
                    value={data.target_fix_node_id || ''}
                    onChange={(e) => onUpdateNodeData(node.id, { target_fix_node_id: e.target.value })}
                    className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1.5 text-xs font-mono text-zinc-200"
                  >
                    <option value="">First active FIX session</option>
                    {fixNodes.map((fn) => (
                      <option key={fn.id} value={fn.id}>
                        {fn.data.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1">
                    FIX Message Template
                  </label>
                  <textarea
                    rows={3}
                    value={data.fix_message_template || ''}
                    onChange={(e) => onUpdateNodeData(node.id, { fix_message_template: e.target.value })}
                    placeholder="35=D|11={{order_id}}|55={{trigger.tag.55}}|54=1|38=1|40=2"
                    className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1.5 text-[11px] font-mono text-zinc-200"
                  />
                </div>
              </div>
            )}

            {/* Transform Config */}
            {node.type === 'transform' && (
              <div className="space-y-2.5 border-t border-zinc-800/70 pt-3">
                <div>
                  <label className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-500 mb-1">
                    Mode
                  </label>
                  <select
                    value={data.transform_mode || 'map'}
                    onChange={(e) =>
                      onUpdateNodeData(node.id, {
                        transform_mode: e.target.value as 'map' | 'script' | 'delay',
                      })
                    }
                    className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1.5 text-xs text-zinc-200"
                  >
                    <option value="map">Extract / Map Variables</option>
                    <option value="script">JavaScript Transform (pm.variables)</option>
                    <option value="delay">Delay / Wait (ms)</option>
                  </select>
                </div>
                {data.transform_mode === 'delay' && (
                  <div>
                    <label className="block text-[10px] text-zinc-400 mb-1">Delay (milliseconds)</label>
                    <input
                      type="number"
                      min={0}
                      step={100}
                      value={data.delay_ms ?? 500}
                      onChange={(e) =>
                        onUpdateNodeData(node.id, { delay_ms: Math.max(0, Number(e.target.value) || 0) })
                      }
                      className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1.5 text-xs font-mono text-zinc-200"
                    />
                  </div>
                )}
                {data.transform_mode === 'script' && (
                  <div className="h-44 border border-zinc-800 rounded overflow-hidden">
                    <JavaScriptEditor
                      value={data.script || ''}
                      onChange={(val) => onUpdateNodeData(node.id, { script: val })}
                      placeholder="// const body = pm.response.json();\n// pm.variables.set('price_idr', Number(body.bid) * 16000);"
                    />
                  </div>
                )}
              </div>
            )}

            {/* File Asset Config */}
            {node.type === 'file_asset' && (
              <div className="space-y-2.5 border-t border-zinc-800/70 pt-3">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Stored PostgreSQL File
                  </label>
                  <button
                    type="button"
                    onClick={onOpenFilesDrawer}
                    className="text-[10px] text-primary hover:underline"
                  >
                    Upload New (&le; 512 KB)
                  </button>
                </div>
                <select
                  value={data.workflow_file_id || ''}
                  onChange={(e) => {
                    const selectedFile = workflowFiles.find((f) => f.id === e.target.value);
                    onUpdateNodeData(node.id, {
                      workflow_file_id: selectedFile?.id,
                      file_name: selectedFile?.name,
                      file_content_type: selectedFile?.content_type,
                      file_size_bytes: selectedFile?.size_bytes,
                      label: selectedFile ? selectedFile.name : 'File Asset',
                    });
                  }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1.5 text-xs font-mono text-zinc-200"
                >
                  <option value="">Choose uploaded workflow file...</option>
                  {workflowFiles.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({formatFileSize(f.size_bytes)})
                    </option>
                  ))}
                </select>
                <p className="text-[10px] text-zinc-500 leading-relaxed">
                  Connect this node&apos;s File handle to an HTTP Request node&apos;s File input port (for multipart or binary uploads).
                </p>
              </div>
            )}
          </>
        )}

        {tab === 'overrides' && node.type === 'http_request' && (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Override URL (optional)
              </label>
              <div className="bg-zinc-900 border border-zinc-800 rounded h-7 flex items-center">
                <VariableInput
                  value={data.override_url || ''}
                  onChange={(val) => onUpdateNodeData(node.id, { override_url: val })}
                  variables={activeVariables}
                  placeholder="Inherit from endpoint (or {{BASE_URL}}/step2)"
                  className="w-full h-full text-xs font-mono"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Body Type Override
              </label>
              <select
                value={data.override_body_type || 'inherit'}
                onChange={(e) =>
                  onUpdateNodeData(node.id, {
                    override_body_type: e.target.value as WorkflowNodeData['override_body_type'],
                  })
                }
                className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1.5 text-xs font-mono text-zinc-200"
              >
                <option value="inherit">Inherit from endpoint</option>
                <option value="none">None</option>
                <option value="json">JSON</option>
                <option value="multipart">Multipart Form (supports DB files)</option>
                <option value="binary">Binary File (from DB files)</option>
                <option value="form">Form URL-Encoded</option>
                <option value="text">Raw Text</option>
              </select>
            </div>

            {/* Multipart File & Text Bindings */}
            {(data.override_body_type === 'multipart' ||
              (!data.override_body_type || data.override_body_type === 'inherit') &&
                boundEndpoint?.config?.body_type === 'multipart') && (
              <div className="space-y-2 border-t border-zinc-800/70 pt-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Multipart Field / File Bindings
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onOpenFilesDrawer}
                      className="text-[10px] text-primary hover:underline"
                    >
                      Files ({workflowFiles.length})
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        updateMultipartBindings([
                          ...(data.multipart_bindings || []),
                          { field_name: 'file', workflow_file_id: workflowFiles[0]?.id, enabled: true },
                        ])
                      }
                      className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
                    >
                      <Plus size={10} />
                      Add
                    </button>
                  </div>
                </div>
                {(data.multipart_bindings || []).map((b, idx) => (
                  <div key={idx} className="p-2 rounded border border-zinc-800 bg-zinc-900/50 space-y-1.5">
                    <div className="flex items-center gap-1.5">
                      <input
                        value={b.field_name}
                        onChange={(e) =>
                          updateMultipartBindings(
                            (data.multipart_bindings || []).map((item, i) =>
                              i === idx ? { ...item, field_name: e.target.value } : item
                            )
                          )
                        }
                        placeholder="form field name (e.g. avatar)"
                        className="flex-1 bg-zinc-950 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          updateMultipartBindings(
                            (data.multipart_bindings || []).filter((_, i) => i !== idx)
                          )
                        }
                        className="p-1 text-zinc-500 hover:text-red-400"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                    <select
                      value={b.workflow_file_id || ''}
                      onChange={(e) =>
                        updateMultipartBindings(
                          (data.multipart_bindings || []).map((item, i) =>
                            i === idx
                              ? {
                                  ...item,
                                  workflow_file_id: e.target.value || undefined,
                                  text_value: e.target.value ? undefined : item.text_value || '',
                                }
                              : item
                          )
                        )
                      }
                      className="w-full bg-zinc-950 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200"
                    >
                      <option value="">-- Text value instead of file --</option>
                      {workflowFiles.map((f) => (
                        <option key={f.id} value={f.id}>
                          File: {f.name} ({formatFileSize(f.size_bytes)})
                        </option>
                      ))}
                    </select>
                    {!b.workflow_file_id && (
                      <div className="bg-zinc-950 border border-zinc-800 rounded h-7 flex items-center">
                        <VariableInput
                          value={b.text_value || ''}
                          onChange={(val) =>
                            updateMultipartBindings(
                              (data.multipart_bindings || []).map((item, i) =>
                                i === idx ? { ...item, text_value: val } : item
                              )
                            )
                          }
                          variables={activeVariables}
                          placeholder="text value or {{var}}"
                          className="w-full h-full text-[11px] font-mono"
                        />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Binary Stored File Selector */}
            {(data.override_body_type === 'binary' ||
              ((!data.override_body_type || data.override_body_type === 'inherit') &&
                boundEndpoint?.config?.body_type === 'binary')) && (
              <div className="space-y-1.5 border-t border-zinc-800/70 pt-2.5">
                <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Binary Payload File (PostgreSQL)
                </label>
                <select
                  value={data.binary_file_id || ''}
                  onChange={(e) =>
                    onUpdateNodeData(node.id, { binary_file_id: e.target.value || undefined })
                  }
                  className="w-full bg-zinc-900 border border-zinc-800 rounded px-2 py-1.5 text-xs font-mono text-zinc-200"
                >
                  <option value="">Inherit endpoint binary / connected File node</option>
                  {workflowFiles.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({formatFileSize(f.size_bytes)})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* JSON / Raw Body Override */}
            {data.override_body_type !== 'multipart' &&
              data.override_body_type !== 'binary' &&
              data.override_body_type !== 'none' && (
                <div className="space-y-1">
                  <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Override Body (optional, supports {'{{...}}'})
                  </label>
                  <textarea
                    rows={5}
                    value={data.override_body || ''}
                    onChange={(e) => onUpdateNodeData(node.id, { override_body: e.target.value })}
                    placeholder='Leave empty to inherit endpoint body, or enter JSON with {{nodes.step1.body.json.id}} / {{trigger.tag.55}}'
                    className="w-full bg-zinc-900 border border-zinc-800 rounded p-2 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
                  />
                </div>
              )}
          </div>
        )}

        {tab === 'overrides' && (node.type === 'grpc_unary' || node.type === 'grpc_stream') && (
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Override JSON Payload (optional, supports {'{{...}}'})
              </label>
              <textarea
                rows={6}
                value={data.override_payload || ''}
                onChange={(e) => onUpdateNodeData(node.id, { override_payload: e.target.value })}
                placeholder='{"symbol": "{{trigger.tag.55}}", "price": "{{trigger.tag.270}}"}'
                className="w-full bg-zinc-900 border border-zinc-800 rounded p-2 text-[11px] font-mono text-zinc-200 focus:outline-none focus:border-zinc-700"
              />
            </div>
          </div>
        )}

        {tab === 'extract' && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Extract Variables to Workflow Scope
              </span>
              <button
                type="button"
                onClick={() =>
                  updateExtractors([
                    ...(data.extractors || []),
                    {
                      id: createWorkflowId('ext'),
                      enabled: true,
                      variable: '',
                      source: node.type === 'fix_session' ? 'tag.270' : 'body.json.token',
                    },
                  ])
                }
                className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800"
              >
                <Plus size={10} />
                Add
              </button>
            </div>
            {(data.extractors || []).length === 0 ? (
              <p className="text-[11px] text-zinc-500">
                Map response fields (e.g. <code>body.json.data.token</code>, <code>header.set-cookie</code>, <code>tag.270</code>) into reusable <code>{'{{var}}'}</code> variables for downstream nodes.
              </p>
            ) : (
              <div className="space-y-2">
                {(data.extractors || []).map((ext, idx) => (
                  <div key={ext.id} className="p-2 rounded border border-zinc-800 bg-zinc-900/50 space-y-1.5">
                    <div className="flex items-center gap-1.5">
                      <input
                        value={ext.variable}
                        onChange={(e) =>
                          updateExtractors(
                            (data.extractors || []).map((item, i) =>
                              i === idx ? { ...item, variable: e.target.value } : item
                            )
                          )
                        }
                        placeholder="variable_name"
                        className="flex-1 bg-zinc-950 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-primary"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          updateExtractors((data.extractors || []).filter((_, i) => i !== idx))
                        }
                        className="p-1 text-zinc-500 hover:text-red-400"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                    <input
                      value={ext.source}
                      onChange={(e) =>
                        updateExtractors(
                          (data.extractors || []).map((item, i) =>
                            i === idx ? { ...item, source: e.target.value } : item
                          )
                        )
                      }
                      placeholder={targetPlaceholder}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded px-2 py-1 text-[11px] font-mono text-zinc-200"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'assert' && (
          <div className="space-y-3">
            {(node.type === 'assert' || node.type === 'condition') && (
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-zinc-400">Rule Combination</span>
                <select
                  value={data.condition_mode || 'all'}
                  onChange={(e) =>
                    onUpdateNodeData(node.id, {
                      condition_mode: e.target.value as 'all' | 'any',
                    })
                  }
                  className="bg-zinc-900 border border-zinc-800 rounded px-2 py-0.5 text-[11px] font-mono text-zinc-200"
                >
                  <option value="all">ALL must pass (AND)</option>
                  <option value="any">ANY must pass (OR)</option>
                </select>
              </div>
            )}

            {renderRulesEditor(
              'rules',
              node.type === 'condition' ? 'Branch Condition Rules' : 'Assertion Rules',
              'Add assertions to validate HTTP/gRPC responses or incoming Stream/FIX messages.'
            )}

            <div className="space-y-1.5 border-t border-zinc-800/70 pt-3">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Optional JS Assertion Script (pm.test / pm.expect)
              </span>
              <div className="h-36 border border-zinc-800 rounded overflow-hidden">
                <JavaScriptEditor
                  value={data.assertion_script || ''}
                  onChange={(val) => onUpdateNodeData(node.id, { assertion_script: val })}
                  placeholder={"pm.test('Response OK', () => {\n  pm.expect(pm.response.code).to.equal(200);\n});"}
                />
              </div>
            </div>
          </div>
        )}

        {tab === 'output' && (
          <div className="space-y-3">
            {!liveState || liveState.status === 'idle' ? (
              <p className="text-zinc-500 text-xs">
                No execution output recorded for this node yet.
              </p>
            ) : (
              <>
                <div className="flex items-center justify-between px-2.5 py-1.5 rounded bg-zinc-900 border border-zinc-800 font-mono text-[11px]">
                  <span className="uppercase font-bold text-zinc-200">{liveState.status}</span>
                  <span className="text-zinc-400 truncate max-w-[180px]">{liveState.detail}</span>
                </div>

                {liveState.assertions && liveState.assertions.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Assertions
                    </div>
                    {liveState.assertions.map((a) => (
                      <div
                        key={a.id}
                        className="flex items-start gap-1.5 px-2 py-1 rounded bg-zinc-900/60 border border-zinc-800/80 text-[11px]"
                      >
                        {a.passed ? (
                          <CheckCircle2 size={12} className="text-emerald-400 mt-0.5 flex-shrink-0" />
                        ) : (
                          <XCircle size={12} className="text-red-400 mt-0.5 flex-shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="text-zinc-200">{a.name}</div>
                          {!a.passed && a.error && (
                            <div className="text-[10px] font-mono text-red-400">{a.error}</div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {liveState.output && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Last Payload / Message
                    </div>
                    <pre className="p-2 rounded bg-zinc-900 border border-zinc-800 text-[11px] font-mono text-zinc-200 overflow-x-auto max-h-64 whitespace-pre-wrap break-all select-text">
                      {liveState.output.fix_message
                        ? liveState.output.fix_message.raw
                        : typeof liveState.output.body === 'object'
                        ? JSON.stringify(liveState.output.body, null, 2)
                        : liveState.output.body_text || ''}
                    </pre>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
