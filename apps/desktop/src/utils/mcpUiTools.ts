/**
 * MCP tools that only change what the app shows (tier `ui`), so the user can follow what an
 * agent is doing (Phase 5 of docs/plans/mcp-server.md).
 */

import type { Endpoint, Workflow } from '@api-lab/api-types';
import { defineTool, type McpToolDefinition } from './mcpTools.ts';

export interface UiToolDeps {
  get: <T>(path: string) => Promise<T>;
  isSignedIn: () => boolean;
  getActiveWorkspaceId: () => string | null;
  /** The collection's workspace, to refuse opening items from another workspace. */
  collectionWorkspaceId: (collectionId: string) => Promise<string | null>;
  openEndpoint: (endpoint: Endpoint) => void;
  openWorkflow: (workflow: Workflow) => void;
  /** Brings the app window forward. */
  focusWindow: () => void;
}

const enc = encodeURIComponent;

export function createUiTools(deps: UiToolDeps): McpToolDefinition[] {
  const requireSignIn = () => {
    if (!deps.isSignedIn()) throw new Error('Not signed in. Sign in to API Lab, then retry.');
  };
  /** Opens only what is verifiably in the active workspace. */
  const sameWorkspace = (workspaceId: string | null, what: string) => {
    const active = deps.getActiveWorkspaceId();
    if (!active) throw new Error('No workspace is open in API Lab. Pick one with set_active_workspace first.');
    if (!workspaceId) throw new Error(`Could not verify which workspace ${what} is in; nothing was opened.`);
    if (workspaceId !== active) {
      throw new Error(`${what} is in another workspace. Switch with set_active_workspace first.`);
    }
  };

  return [
    defineTool<{ endpoint_id: string }>({
      name: 'open_endpoint',
      title: 'Open endpoint',
      description: 'Open an endpoint in its tab in API Lab and focus it, so the user sees it.',
      tier: 'ui',
      inputSchema: {
        type: 'object',
        properties: { endpoint_id: { type: 'string' } },
        required: ['endpoint_id'],
        additionalProperties: false,
      },
      handler: async ({ endpoint_id }) => {
        requireSignIn();
        const ep = await deps.get<Endpoint>(`/endpoints/${enc(endpoint_id)}`);
        sameWorkspace(await deps.collectionWorkspaceId(ep.collection_id), `Endpoint "${ep.name}"`);
        deps.openEndpoint(ep);
        deps.focusWindow();
        return { opened: { endpoint_id: ep.id, name: ep.name, protocol: ep.protocol } };
      },
    }),

    defineTool<{ workflow_id: string }>({
      name: 'open_workflow',
      title: 'Open workflow',
      description: 'Open a workflow on its canvas in API Lab and focus it, so the user can watch runs.',
      tier: 'ui',
      inputSchema: {
        type: 'object',
        properties: { workflow_id: { type: 'string' } },
        required: ['workflow_id'],
        additionalProperties: false,
      },
      handler: async ({ workflow_id }) => {
        requireSignIn();
        const wf = await deps.get<Workflow>(`/workflows/${enc(workflow_id)}`);
        sameWorkspace(wf.workspace_id, `Workflow "${wf.name}"`);
        deps.openWorkflow(wf);
        deps.focusWindow();
        return { opened: { workflow_id: wf.id, name: wf.name } };
      },
    }),
  ];
}
