import React from 'react';
import ReactDOM from 'react-dom/client';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './index.css';
import { logger } from './utils/logger.ts';
import { initDesktopLogging } from './utils/loggerRuntime.ts';
import { isApiError } from './utils/apiError.ts';

void initDesktopLogging();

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
  queryCache: new QueryCache({
    onError: (error, query) => logQueryFailure('query', query.queryKey, error),
  }),
  mutationCache: new MutationCache({
    onError: (error, _variables, _context, mutation) =>
      logQueryFailure('mutation', mutation.options.mutationKey, error),
  }),
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      staleTime: 5000,
    },
  },
});

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
