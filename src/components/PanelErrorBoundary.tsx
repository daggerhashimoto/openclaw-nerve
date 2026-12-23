import { Component, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

interface PanelErrorBoundaryProps {
  children: ReactNode;
  /** Inline label shown in the fallback (e.g. "Chat", "Sessions") */
  name?: string;
}

interface PanelErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

/**
 * Lightweight error boundary for individual panels / lazy-loaded features.
 *
 * Unlike the root ErrorBoundary (which shows a full-screen crash page),
 * this renders a small inline fallback with a "Retry" button that resets
 * the boundary state so the children can re-mount without a full page reload.
 */
export class PanelErrorBoundary extends Component<PanelErrorBoundaryProps, PanelErrorBoundaryState> {
  state: PanelErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): PanelErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(`[PanelErrorBoundary:${this.props.name ?? 'unknown'}]`, error, info.componentStack);
  }

  private handleRetry = () => {
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-full min-h-[5.3333rem] flex-1 flex-col items-center justify-center gap-[0.8rem] p-[1.0667rem] text-center">
          <p className="type-title">
            {this.props.name ? `${this.props.name} crashed` : 'Something went wrong'}
          </p>
          <pre className="type-mono max-h-[8rem] max-w-full overflow-auto whitespace-pre-wrap text-red-text [overflow-wrap:anywhere]">
            {this.state.error?.message}
          </pre>
          <Button size="row" onClick={this.handleRetry}>Retry</Button>
        </div>
      );
    }
    return this.props.children;
  }
}
