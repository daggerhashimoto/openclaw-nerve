import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { ReplyField } from './ReplyField';

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    sessions: [{ sessionKey: 'agent:ada:main', label: 'Ada' }],
    identityNames: { ada: 'Ada', bo: 'Bo' },
    agentName: 'Atlas',
    currentSession: 'agent:bo:main',
    sessionsReady: true,
  }),
}));

vi.mock('./deskEnv', () => ({
  useDeskEnv: () => ({ compact: false }),
}));

const startSend = vi.fn(() => Promise.resolve(true));

vi.mock('../replies', () => ({
  canSend: () => true,
  startSend: (...args: unknown[]) => startSend(...args),
}));

vi.mock('../useInlineReplies', () => ({
  useReplyBusy: () => false,
}));

function type(text: string, caret = text.length) {
  const input = screen.getByLabelText('Nudge Scout') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.select(input, { target: { selectionStart: caret, selectionEnd: caret } });
  return input;
}

describe('ReplyField mention pills', () => {
  it('offers the roster after an @, applies it with Enter, and sends the raw text', async () => {
    render(<ReplyField config={{ store: {}, connected: true, connecting: false }} sessionKey="agent:bo:main" name="Scout" verb="Nudge" />);
    const input = type('ping @ad');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('ping @ada ');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
      await Promise.resolve();
    });
    expect(startSend).toHaveBeenCalledWith(expect.anything(), 'agent:bo:main', false, 'ping @ada ', 'item');
  });

  it('Escape puts the menu away before it closes the field', async () => {
    render(<ReplyField config={{ store: {}, connected: true, connecting: false }} sessionKey="agent:bo:main" name="Scout" verb="Nudge" onClose={vi.fn()} />);
    const input = type('ping @a');

    expect(await screen.findByRole('listbox', { name: 'Agent mentions' })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape', bubbles: true });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('wears a pill for a known mention and none for an unknown word', () => {
    const { container } = render(<ReplyField config={{ store: {}, connected: true, connecting: false }} sessionKey="agent:bo:main" name="Scout" verb="Nudge" />);
    type('ask @ada or @zz');

    expect([...container.querySelectorAll('.pill')].map((pill) => pill.textContent)).toEqual(['@ada']);
  });

  it('puts the menu away when a send clears a field it keeps', async () => {
    startSend.mockClear();
    render(<ReplyField config={{ store: {}, connected: true, connecting: false }} sessionKey="agent:bo:main" name="Scout" verb="Nudge" />);
    const input = type('ping @a');

    expect(await screen.findByRole('listbox', { name: 'Agent mentions' })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await Promise.resolve();
    });
    expect(input.value).toBe('');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});
