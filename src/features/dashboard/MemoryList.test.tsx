import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryList } from './MemoryList';
import type { Memory } from '@/types';

type FetchResponse = {
  ok: boolean;
  json: () => Promise<unknown>;
};

function jsonResponse(data: unknown): FetchResponse {
  return {
    ok: true,
    json: async () => data,
  };
}

describe('MemoryList', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('separates the disclosure from its actions and returns focus when the menu closes', async () => {
    const user = userEvent.setup();
    render(<MemoryList compact agentId="alpha" memories={[
      { type: 'section', text: 'Planning' }, { type: 'item', text: 'Review on Friday' },
    ]} onRefresh={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: /Planning/ });
    const actions = screen.getByRole('button', { name: 'Memory actions' });
    expect(toggle.contains(actions)).toBe(false);
    await user.click(actions);
    await user.tab();
    await user.keyboard('{Escape}');
    expect(actions).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Review on Friday')).toBeVisible();
  });

  it('distinguishes a pending read from failure, an empty list and a refresh', async () => {
    const user = userEvent.setup();
    const props = { agentId: 'alpha', onRefresh: vi.fn(), memories: [] };
    const { rerender } = render(<MemoryList {...props} isLoading />);
    expect(screen.getByText('Loading memories').closest('[role="status"]')).toBeTruthy();
    expect(screen.queryByText('No memories yet')).toBeNull();
    rerender(<MemoryList {...props} loadFailed />);
    expect(screen.queryByText('No memories yet')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(props.onRefresh).toHaveBeenCalledOnce();
    rerender(<MemoryList {...props} />);
    expect(screen.getByText('No memories yet')).toBeInTheDocument();
    rerender(<MemoryList {...props} isLoading memories={[{ type: 'section', text: 'Existing' }]} />);
    expect(await screen.findByText('Existing')).toBeInTheDocument();
    expect(screen.queryByText('Loading memories')).toBeNull();
    rerender(<MemoryList {...props} loadFailed memories={[{ type: 'section', text: 'Existing' }]} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh');
    expect(screen.getByText('Existing')).toBeInTheDocument();
  });

  it('leaves Escape for the current panel when the memory menu is hidden', async () => {
    const user = userEvent.setup();
    const { container } = render(<MemoryList compact agentId="alpha" memories={[
      { type: 'section', text: 'Planning' },
    ]} onRefresh={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Memory actions' }));
    container.hidden = true;
    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(true);
  });

  it('keeps compact memory actions easy to tap without toggling the section', async () => {
    const user = userEvent.setup();
    const memories: Memory[] = [{ type: 'section', text: 'Project' }];
    render(<MemoryList compact memories={memories} agentId="alpha" onRefresh={vi.fn()} />);

    const menu = screen.getByRole('button', { name: 'Memory actions' });
    const section = screen.getByText('Project').closest('[aria-expanded]')!;
    const expanded = section.getAttribute('aria-expanded');
    menu.focus();
    await user.keyboard('{Enter}');
    expect(section).toHaveAttribute('aria-expanded', expanded);
    for (const label of ['Memory actions', 'Edit memory', 'Delete memory']) {
      expect(screen.getByRole('button', { name: label })).toHaveClass('size-[44px]');
    }
  });

  it('preserves an unsaved memory draft when switching away and back to the same agent', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    const alphaMemories: Memory[] = [{ type: 'section', text: 'Project' }];
    const bravoMemories: Memory[] = [{ type: 'section', text: 'Other' }];

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/memories/section?title=Project&agentId=alpha') {
        return Promise.resolve(jsonResponse({ ok: true, content: 'alpha memory' }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { rerender } = render(
      <MemoryList
        agentId="alpha"
        memories={alphaMemories}
        onRefresh={onRefresh}
      />,
    );

    await user.click(screen.getByTitle('Edit section'));

    const editor = await screen.findByLabelText('Edit Project');
    expect(editor).toHaveValue('alpha memory');

    await user.type(editor, ' draft');
    expect(editor).toHaveValue('alpha memory draft');

    rerender(
      <MemoryList
        agentId="bravo"
        memories={bravoMemories}
        onRefresh={onRefresh}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByLabelText('Edit Project')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Other')).toBeInTheDocument();

    rerender(
      <MemoryList
        agentId="alpha"
        memories={alphaMemories}
        onRefresh={onRefresh}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Edit Project')).toHaveValue('alpha memory draft');
    });
  });
});
