import { Component, ErrorInfo, ReactNode } from 'react';
import { RotateCw, TriangleAlert } from 'lucide-react';
import { logger } from '../utils/logger.ts';
import { crashTrigger } from '../utils/diagnostics.ts';
import { DiagnosticsActions } from './common/DiagnosticsActions';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  componentStack: string | null;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    componentStack: null,
  };

  public static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    const componentStack = errorInfo.componentStack ?? null;
    this.setState({ componentStack });
    logger.error('react', `render crash: ${error.message}`, {
      error,
      componentStack,
    });
    // The user may reload right away; write it to the file now.
    void logger.flush();
  }

  public render() {
    if (this.state.hasError) {
      return <CrashScreen error={this.state.error} componentStack={this.state.componentStack} />;
    }

    return this.props.children;
  }
}

interface CrashScreenProps {
  error: Error | null;
  componentStack: string | null;
}

/**
 * Full-window crash screen. Depends on nothing inside the boundary (no QueryClient,
 * no app providers), so it renders even when those are what crashed.
 */
const CrashScreen: React.FC<CrashScreenProps> = ({ error, componentStack }) => {
  const details = [error?.stack || error?.message || 'Unknown error', componentStack && `\nComponent stack:${componentStack}`]
    .filter(Boolean)
    .join('\n');

  return (
    <div className="h-screen w-screen bg-zinc-950 text-zinc-100 font-sans flex items-center justify-center p-6 select-text">
      <div className="w-full max-w-2xl bg-zinc-900 border border-zinc-800 rounded-[5px]">
        <div className="flex items-start gap-3 px-4 py-3 border-b border-zinc-800">
          <TriangleAlert className="w-4 h-4 text-rose-400 mt-0.5 flex-shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-zinc-100">API Lab hit an unexpected error</h2>
            <p className="mt-0.5 text-xs text-zinc-400 break-words">
              {error?.name ?? 'Error'}: {error?.message ?? 'Unknown error'}
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">
              Copy diagnostics and attach it to a bug report. The full error is also in the log file.
            </p>
          </div>
        </div>

        {/* Scrolls as a whole viewer, never per line. */}
        <pre className="m-0 px-4 py-3 max-h-80 overflow-auto bg-zinc-950 text-[11px] leading-relaxed font-mono text-zinc-300 whitespace-pre">
          {details}
        </pre>

        <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-t border-zinc-800">
          <DiagnosticsActions primary getTrigger={() => crashTrigger(error, componentStack)} />
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[3px] bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-200 text-xs font-medium transition cursor-pointer"
          >
            <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
            Reload application
          </button>
        </div>
      </div>
    </div>
  );
};
