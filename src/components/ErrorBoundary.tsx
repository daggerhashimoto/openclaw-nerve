import { Component, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

/**
 * Root-level React error boundary for the Nerve application.
 *
 * Catches unhandled render errors and displays a full-screen crash page
 * with the error message and a reload button. Wrap the entire app tree
 * with this component. For panel-scoped recovery see {@link PanelErrorBoundary}.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-dvh flex-col items-center justify-center bg-background p-8 text-foreground">
          <h1 className="type-title mb-3">Something went wrong</h1>
          <pre className="mb-4 max-w-lg overflow-auto rounded-[3px] border border-border bg-card p-3 font-mono text-[0.8rem] text-muted-foreground">
            {this.state.error?.message}
          </pre>
          <button type="button" className="btn" data-variant="main" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
