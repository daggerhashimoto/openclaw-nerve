import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KanbanHeader } from './KanbanHeader';
import type { KanbanProposal } from './hooks/useProposals';
import { BackNavigationContext } from '@/pwa/backNavigationContext';
import type { BackHandler, BackNavigator } from '@/pwa/backNavigation';

const scrollIntoView = vi.fn();

beforeEach(() => {
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
});

afterEach(() => {
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});

function makeProposal(id: string, title: string): KanbanProposal {
  return {
    id,
    type: 'create',
    payload: { title },
    proposedBy: 'agent:designer',
    proposedAt: Date.now(),
    status: 'pending',
    version: 1,
  };
}

const proposals = [makeProposal('p-1', 'Alpha proposal'), makeProposal('p-2', 'Bravo proposal')];

function headerProps(props: Partial<React.ComponentProps<typeof KanbanHeader>> = {}): React.ComponentProps<typeof KanbanHeader> {
  return {
    filters: { q: '', priority: [], assignee: '', labels: [] },
    onFiltersChange: vi.fn(),
    statusCounts: {},
    onCreateTask: vi.fn(),
    proposals,
    pendingProposalCount: proposals.length,
    ...props,
  };
}

function renderHeader(props: Partial<React.ComponentProps<typeof KanbanHeader>> = {}) {
  return render(<KanbanHeader {...headerProps(props)} />);
}

/** A navigator that records handlers and lets a test press back. */
function createRecordingNavigator() {
  const handlers: BackHandler[] = [];
  const navigator: BackNavigator = {
    attach: () => {},
    detach: () => {},
    register(onBack) {
      handlers.push(onBack);
      return () => {
        const index = handlers.indexOf(onBack);
        if (index >= 0) handlers.splice(index, 1);
      };
    },
    handlerCount: () => handlers.length,
  };
  const pressBack = () => {
    act(() => {
      handlers[handlers.length - 1]?.();
    });
  };
  return { navigator, pressBack };
}

describe('KanbanHeader', () => {
  it('distinguishes a failed proposal request from an empty inbox', () => {
    const retry = vi.fn();
    renderHeader({ proposalError: 'HTTP 503', proposals: [], pendingProposalCount: 0, onRetryProposals: retry });
    fireEvent.click(screen.getByRole('button', { name: 'Agent proposals unavailable' }));
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 503');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('empties the search box when the board clears the search', () => {
    const { rerender } = renderHeader({ filters: { q: 'invoice', priority: [], assignee: '', labels: [] } });
    expect(screen.getByRole('searchbox', { name: 'Search tasks' })).toHaveValue('invoice');

    rerender(<KanbanHeader {...headerProps()} />);

    expect(screen.getByRole('searchbox', { name: 'Search tasks' })).toHaveValue('');
  });

  it('keeps the proposal inbox closed until asked', () => {
    renderHeader();

    expect(screen.queryByText('Alpha proposal')).not.toBeInTheDocument();
  });

  it('highlightProposalId opens the inbox and marks the proposal', () => {
    renderHeader({ highlightProposalId: 'p-2' });

    const marked = screen.getByText('Bravo proposal').closest('[data-highlighted]');
    expect(marked).toHaveAttribute('data-highlighted', 'true');
    expect(screen.getByText('Alpha proposal').closest('[data-highlighted="true"]')).toBeNull();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(marked);
  });

  it('marks the proposal once it arrives after the inbox opened', () => {
    const view = renderHeader({ highlightProposalId: 'p-2', proposals: [], pendingProposalCount: 0 });
    expect(scrollIntoView).not.toHaveBeenCalled();

    view.rerender(<KanbanHeader {...headerProps({ highlightProposalId: 'p-2' })} />);

    expect(screen.getByText('Bravo proposal').closest('[data-highlighted]')).toHaveAttribute('data-highlighted', 'true');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('closes the inbox on Back and clears the highlight before the view can change', () => {
    const { navigator, pressBack } = createRecordingNavigator();
    render(
      <BackNavigationContext.Provider value={navigator}>
        <KanbanHeader {...headerProps({ highlightProposalId: 'p-2' })} />
      </BackNavigationContext.Provider>,
    );

    expect(screen.getByText('Bravo proposal')).toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(1);

    pressBack();

    expect(screen.queryByText('Bravo proposal')).not.toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(0);

    // Reopening starts clean: the deep-link highlight is gone, but the board is still here.
    fireEvent.click(screen.getByRole('button', { name: /Agent proposals/ }));
    expect(screen.getByText('Alpha proposal')).toBeInTheDocument();
    expect(screen.getByText('Bravo proposal').closest('[data-highlighted]')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Tasks' })).toBeInTheDocument();
  });
});
