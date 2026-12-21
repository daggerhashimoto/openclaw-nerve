import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

  it('finds items inside collapsed sections and restores the original groups on Escape', async () => {
    const user = userEvent.setup();
    render(<MemoryList agentId="search" memories={[
      { type: 'section', text: 'Planning' }, { type: 'item', text: 'Review on Friday' },
      { type: 'section', text: 'Studio' }, { type: 'item', text: 'Publish the report' },
      { type: 'daily', date: '2026-12-12-2100', text: 'Evening summary' },
    ]} onRefresh={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /Studio/ }));
    const input = screen.getByRole('textbox', { name: 'Search memories' });
    await user.type(input, 'friday');
    expect(screen.getByText('Friday').parentElement).toHaveTextContent('Review on Friday');
    expect(screen.getByRole('button', { name: /Planning/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('Studio')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Planning/ }));
    expect(screen.queryByText('Friday')).toBeNull();
    await user.click(input);
    await user.keyboard('{Escape}');
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(screen.queryByText('Review on Friday')).toBeNull();
    expect(screen.getByText('Publish the report')).toBeVisible();
    await user.type(input, '2100');
    expect(screen.getByText('Evening summary')).toBeVisible();
    expect(screen.getByText('21:00')).toBeVisible();
    expect(screen.queryByText('Planning')).toBeNull();
    await user.type(input, '1');
    expect(screen.getByText('No matching memories')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(input).toHaveFocus();
    expect(screen.getByText('Publish the report')).toBeVisible();
  });

  it('deletes the copy the user pointed at when two sections hold the same text', async () => {
    const user = userEvent.setup();
    const deletes: unknown[] = [];
    globalThis.fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'DELETE') deletes.push(JSON.parse(String(init.body)));
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;
    render(<MemoryList agentId="copies" memories={[
      { type: 'section', text: 'Work' }, { type: 'item', text: 'Same text' },
      { type: 'section', text: 'Home' }, { type: 'item', text: 'Same text' },
    ]} onRefresh={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /Work/ }));
    await user.click(screen.getByRole('button', { name: /Home/ }));

    await user.click(screen.getAllByRole('button', { name: /delete/i }).at(-1)!);
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /delete/i }));

    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(deletes[0]).toMatchObject({ query: 'Same text', type: 'item', section: 'Home' });
  });

  it('highlights original characters and clears a search from the focused button', async () => {
    const user = userEvent.setup();
    render(<MemoryList agentId="notes" memories={[
      { type: 'item', text: 'İstanbul Friday meeting' },
    ]} onRefresh={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: 'Search memories' });
    await user.type(input, 'friday');
    expect(screen.getByText('Friday').tagName).toBe('MARK');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Clear search' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    await user.type(input, 'İstanbul');
    expect(screen.getByText('İstanbul').tagName).toBe('MARK');
  });

  it('reads long loose notes without opening an editor or fetching a section', async () => {
    const user = userEvent.setup();
    const text = 'Daily briefing instructions. Include the calendar and all pending decisions.';
    const fetch = vi.fn();
    globalThis.fetch = fetch;
    render(<MemoryList agentId="notes" memories={[
      { type: 'item', text }, { type: 'daily', text: '2026-12-13', date: '2026-12-13' },
    ]} onRefresh={vi.fn()} />);
    const note = screen.getByRole('button', { name: text });
    await user.click(note);
    expect(note).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{Enter}');
    expect(note).toHaveAttribute('aria-expanded', 'false');
    const input = screen.getByRole('textbox', { name: 'Search memories' });
    await user.type(input, 'decisions');
    expect(screen.getByText('decisions').tagName).toBe('MARK');
    expect(screen.getByRole('button', { name: /decisions/ })).not.toHaveTextContent('Daily briefing');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: /Saved notes/ }));
    expect(screen.queryByText(text)).toBeNull();
    expect(screen.getByRole('button', { name: /Daily notes/ })).toBeVisible();
    expect(screen.getByText('Sunday')).toBeVisible();
    expect(screen.getByText('Dec 13')).toHaveAttribute('datetime', '2026-12-13');
    expect(fetch).not.toHaveBeenCalled();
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

  it('lets the first Escape dismiss the new memory dialog above an open menu', async () => {
    const user = userEvent.setup();
    render(<MemoryList compact agentId="alpha" memories={[
      { type: 'section', text: 'Planning' },
    ]} onRefresh={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Memory actions' }));
    screen.getByRole('button', { name: 'Add new memory' }).focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog')).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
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
