import React from 'react';
import ReactDOM from 'react-dom/client';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './index.css';
import { logger } from './utils/logger.ts';
import { initDesktopLogging } from './utils/loggerRuntime.ts';
import { errorToastAllowed, isApiError } from './utils/apiError.ts';
import { installUnhandledApiErrorToasts, notifyApiError } from './api/client';
import { setMcpQueryClient, startMcpBridge } from './utils/mcpRuntime.ts';
import { McpApprovalPrompt } from './components/settings/McpApprovalPrompt';
import { initAppLogic } from './utils/appLogic.ts';

void initDesktopLogging();
installUnhandledApiErrorToasts(window);

/**
 * Server failures are already logged by `apiRequest`; here they only add the query or
 * mutation key (debug). Anything else that fails inside a query is a real error.
 */
function logQueryFailure(kind: 'query' | 'mutation', key: unknown, error: unknown) {
  const level = isApiError(error) ? 'debug' : 'error';
  const message = error instanceof Error ? error.message : String(error);
  logger.log(level, kind, `${kind} failed: ${message}`, { key, error });
}

const queryClient = new QueryClient({
  // Error toasts are raised only for failures nobody handles: every failed query (a
  // queryFn that recovers catches inside itself), and mutations without their own onError.
  // `meta: { errorToast: false }` opts out where the component renders the error itself.
  queryCache: new QueryCache({
    onError: (error, query) => {
      logQueryFailure('query', query.queryKey, error);
      if (errorToastAllowed(query.meta)) notifyApiError(error);
    },
  }),
  mutationCache: new MutationCache({
    onError: (error, _variables, _context, mutation) => {
      logQueryFailure('mutation', mutation.options.mutationKey, error);
      if (!mutation.options.onError && errorToastAllowed(mutation.meta)) notifyApiError(error);
    },
  }),
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      staleTime: 5000,
    },
  },
});

setMcpQueryClient(queryClient);

const rootElement = document.getElementById('root') as HTMLElement;

// Request, protocol and spec logic is Rust compiled to WebAssembly (packages/app-logic).
// It must be loaded before anything calls it: the UI and the MCP bridge.
initAppLogic()
  .then(() => {
    void startMcpBridge();
    ReactDOM.createRoot(rootElement).render(
      <React.StrictMode>
        <ErrorBoundary>
          <QueryClientProvider client={queryClient}>
            <App />
            <McpApprovalPrompt />
          </QueryClientProvider>
        </ErrorBoundary>
      </React.StrictMode>
    );
  })
  .catch((error: unknown) => {
    logger.error('app', 'Could not load the app logic module', { error });
    rootElement.textContent = `API Lab could not start: ${error instanceof Error ? error.message : String(error)}`;
  });
