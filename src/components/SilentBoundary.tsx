import { Component, type ReactNode } from 'react';

interface SilentBoundaryProps {
  children: ReactNode;
  /** Named in the console when the part is dropped. */
  name: string;
}

/**
 * For a part that draws nothing and that the page can do without: if it throws, it is dropped and
 * the rest goes on, with the error in the console. A part people look at takes
 * {@link PanelErrorBoundary}, which says what crashed and offers a retry.
 */
export class SilentBoundary extends Component<SilentBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(`[SilentBoundary:${this.props.name}]`, error, info.componentStack);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}
