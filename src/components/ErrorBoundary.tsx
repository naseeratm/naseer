import React from 'react';
import { AlertTriangle, RotateCcw, Loader2 } from 'lucide-react';

export interface ErrorBoundaryProps {
  /** Heading displayed in the recovery card (supports English & Arabic). */
  title?: string;
  /** Descriptive fallback guidance shown beneath the heading. */
  fallbackMessage?: string;
  /** Optional callback triggered when the user clicks "Reset Panel". */
  onReset?: () => void;
  /** Optional key; when it changes, the boundary automatically clears a caught error. */
  resetKey?: string | number | null;
  /** Optional container classes to match surrounding layout geometry. */
  className?: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string | null;
}

/**
 * Production React Error Boundary & WebGL / Panel recovery guard.
 * Prevents unexpected runtime exceptions inside heavy subtrees (Three.js WebGL viewport,
 * PyVista binary viewers, charts, tables, or lazy modals) from blank-screening the workbench.
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public override state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: null,
  };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Unexpected rendering error occurred.',
    };
  }

  public override componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error('[NASEER ErrorBoundary]', this.props.title || 'Panel', error, errorInfo?.componentStack);
  }

  public override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: null });
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: null });
    if (this.props.onReset) {
      this.props.onReset();
    }
  };

  public override render(): React.ReactNode {
    if (this.state.hasError) {
      const title = this.props.title || 'Panel Recovery Guard / استعادة اللوحة';
      const fallbackMessage =
        this.props.fallbackMessage ||
        'An unexpected rendering or WebGL error occurred inside this panel. Your project state and backend solver jobs remain intact. / حدث خطأ غير متوقع في عرض هذه اللوحة. بيانات مشروعك ومهام المحلل لا تزال محفوظة.';

      return (
        <div
          role="alert"
          className={`flex min-h-[220px] w-full flex-1 items-center justify-center bg-slate-950/95 p-6 ${this.props.className || ''}`}
        >
          <div className="w-full max-w-lg rounded-xl border border-rose-500/35 bg-slate-900/95 p-5 shadow-2xl">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-400">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">{fallbackMessage}</p>
                {this.state.errorMessage && (
                  <pre className="mt-3 max-h-28 overflow-auto rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-[11px] text-rose-300/90 whitespace-pre-wrap break-words">
                    {this.state.errorMessage}
                  </pre>
                )}
                <div className="mt-4 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={this.handleReset}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25 hover:text-white"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset Panel / إعادة تعيين اللوحة
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export interface PanelLoadingFallbackProps {
  label?: string;
  compact?: boolean;
}

/**
 * Lightweight, non-jarring Suspense fallback for lazy-loaded workbench panels and modals.
 */
export const PanelLoadingFallback: React.FC<PanelLoadingFallbackProps> = ({
  label = 'Loading module…',
  compact = false,
}) => (
  <div
    className={`flex w-full items-center justify-center bg-slate-950/80 text-slate-400 ${
      compact ? 'h-24 p-4' : 'min-h-[260px] flex-1 p-8'
    }`}
  >
    <div className="flex items-center gap-2.5 rounded-lg border border-slate-800 bg-slate-900/90 px-4 py-2.5 text-xs text-slate-300 shadow-lg">
      <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
      <span>{label}</span>
    </div>
  </div>
);
