/**
 * A message chat.history cut short, in the bubble: "Show more" reads the rest, says so while the read
 * is out, and offers Retry with the reason when it fails.
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/features/markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('@/features/charts/InlineChart', () => ({ default: () => null }));

import { MessageBubble } from './MessageBubble';
import type { ChatMsg } from './types';

function row(patch: Partial<ChatMsg> = {}): ChatMsg {
  return {
    msgId: 'h-a-1-0',
    role: 'assistant',
    html: '',
    rawText: 'The start of a long reply',
    timestamp: new Date('2026-12-07T19:00:00Z'),
    cutShort: true,
    ...patch,
  };
}

function bubble(msg: ChatMsg, onShowMore?: (row: ChatMsg) => Promise<void>, onToggleCollapse: (index: number) => void = () => {}) {
  return <MessageBubble msg={msg} index={0} isCollapsed={false} isMemoryCollapsed={false} onToggleCollapse={onToggleCollapse} onToggleMemory={() => {}} onShowMore={onShowMore} />;
}

describe('MessageBubble: a message cut short', () => {
  it('offers Show more, and reads the rest of that row when asked', async () => {
    let finish!: () => void;
    const onShowMore = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const msg = row();
    render(bubble(msg, onShowMore));

    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(onShowMore).toHaveBeenCalledWith(msg);
    const loading = screen.getByRole('button', { name: 'Loading the rest' });
    expect(loading).toBeDisabled();

    finish();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show more' })).toBeEnabled());
  });

  it('says the rest could not be loaded, and tries again on Retry', async () => {
    const onShowMore = vi.fn()
      .mockRejectedValueOnce(new Error('The gateway could not return it (not found)'))
      .mockResolvedValueOnce(undefined);
    render(bubble(row({ role: 'user' }), onShowMore));

    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load the rest of this message.');
    expect(alert).toHaveAttribute('title', 'The gateway could not return it (not found)');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(onShowMore).toHaveBeenCalledTimes(2));
    await screen.findByRole('button', { name: 'Show more' });
  });

  it('reads the rest from the keyboard in an open intermediate reply, without folding it', async () => {
    const user = userEvent.setup();
    const onShowMore = vi.fn()
      .mockRejectedValueOnce(new Error('not found'))
      .mockResolvedValueOnce(undefined);
    const onToggleCollapse = vi.fn();
    render(bubble(row({ intermediate: true }), onShowMore, onToggleCollapse));

    // Show more and Retry sit inside the reply's fold toggle; their keys are theirs alone
    (await screen.findByRole('button', { name: 'Show more' })).focus();
    await user.keyboard('{Enter}');
    expect(onShowMore).toHaveBeenCalledTimes(1);
    await screen.findByRole('alert');

    screen.getByRole('button', { name: 'Retry' }).focus();
    await user.keyboard(' ');
    await waitFor(() => expect(onShowMore).toHaveBeenCalledTimes(2));
    expect(onToggleCollapse).not.toHaveBeenCalled();

    // The fold toggle itself still folds on Enter
    const toggle = screen.getAllByRole('button').find((el) => el.getAttribute('aria-expanded') === 'true');
    toggle!.focus();
    await user.keyboard('{Enter}');
    expect(onToggleCollapse).toHaveBeenCalledWith(0);
  });

  it('shows no button on a whole message, or with nothing to read the rest through', async () => {
    const { rerender } = render(bubble(row({ cutShort: undefined }), vi.fn()));
    await screen.findByText('The start of a long reply');
    expect(screen.queryByTestId('show-more')).toBeNull();

    rerender(bubble(row()));
    expect(screen.queryByTestId('show-more')).toBeNull();
  });
});
