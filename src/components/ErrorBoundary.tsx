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
        <div className="paper-ground flex h-dvh flex-col items-center justify-center p-[2.1333rem]" role="alert">
          <div className="flex w-full max-w-[34.6667rem] flex-col items-start">
            <h1 className="type-heading">Nerve could not draw this page</h1>
            <p className="type-text mt-[0.2667rem] text-muted-foreground">An error stopped it. Reload the page to go on.</p>
            <pre className="surface-code my-[1.3333rem] max-h-[40dvh] w-full overflow-auto whitespace-pre-wrap break-words px-[0.9333rem] py-[0.6667rem]">
              {this.state.error?.message}
            </pre>
            <button type="button" className="btn" data-variant="main" onClick={() => window.location.reload()}>Reload</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
