import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InputBar, resetInputBarComposerSnapshotForTests, type InputBarHandle } from './InputBar';
import type { QuotedMessage } from './messageQuote';
import type { SendResult } from './types';

const room = vi.hoisted(() => ({ current: 'room-a' }));
vi.mock('@/contexts/SessionContext', () => {
  const sessions: unknown[] = [];
  return { useSessionContext: () => ({ sessions, agentName: '赵敏', currentSession: room.current }) };
});
vi.mock('@/contexts/SettingsContext', () => ({ useSettings: () => ({}) }));
vi.mock('@/features/voice/useVoiceInput', () => ({
  useVoiceInput: () => ({ voiceState: 'idle', clearError: vi.fn() }),
}));

const quoted: QuotedMessage = {
  id: 'turn-1',
  author: '赵敏',
  text: '建议先做 A\n再验证 B',
  preview: '建议先做 A 再验证 B',
};

function setup(onSend: (text: string) => Promise<SendResult>) {
  const ref = createRef<InputBarHandle>();
  const view = render(<InputBar ref={ref} onSend={onSend} agentName="赵敏" />);
  const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
  return {
    input,
    rerenderForRoom: (nextRoom: string) => {
      room.current = nextRoom;
      view.rerender(<InputBar ref={ref} onSend={onSend} agentName="赵敏" />);
    },
    quote: (q: QuotedMessage = quoted) => act(() => { ref.current?.quoteMessage(q); }),
    type: (value: string) => fireEvent.input(input, { target: { value } }),
    clickSend: () => fireEvent.click(screen.getByLabelText('Send message')),
  };
}

describe('composer quote reply', () => {
  beforeEach(() => {
    room.current = 'room-a';
    resetInputBarComposerSnapshotForTests();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  });

  afterEach(() => {
    localStorage.removeItem('nerve-input-history');
    vi.unstubAllGlobals();
  });

  it('previews the quote without touching the draft and sends it as a Markdown blockquote', async () => {
    const onSend = vi.fn(async () => ({ ok: true } as const));
    const { input, quote, type, clickSend } = setup(onSend);
    type('就按这个方案改');

    quote();
    expect(screen.getByRole('group', { name: 'Quote from 赵敏' })).toBeInTheDocument();
    expect(input.value).toBe('就按这个方案改');
    expect(document.activeElement).toBe(input);

    clickSend();
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('> 赵敏: 建议先做 A\n> 再验证 B\n\n就按这个方案改', undefined, undefined));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Quote from 赵敏' })).not.toBeInTheDocument());
  });

  it('clears the quote with the close button or Escape and keeps the draft text', () => {
    const onSend = vi.fn(async () => ({ ok: true } as const));
    const { input, quote, type } = setup(onSend);
    type('保留这段草稿');
    quote();

    fireEvent.click(screen.getByRole('button', { name: 'Remove quote' }));
    expect(screen.queryByRole('group', { name: 'Quote from 赵敏' })).not.toBeInTheDocument();
    expect(input.value).toBe('保留这段草稿');

    quote();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Quote from 赵敏' })).not.toBeInTheDocument();
    expect(input.value).toBe('保留这段草稿');
  });

  it('restores the quote and reply text after a refused send', async () => {
    const onSend = vi.fn(async () => ({ ok: false, error: 'busy' } as const));
    const { input, quote, type, clickSend } = setup(onSend);
    type('再确认一下');
    quote();
    clickSend();

    await waitFor(() => expect(screen.getByText(/did not take this message: busy/)).toBeInTheDocument());
    expect(input.value).toBe('再确认一下');
    expect(screen.getByRole('group', { name: 'Quote from 赵敏' })).toBeInTheDocument();
  });

  it('keeps quote drafts separate per room', () => {
    const onSend = vi.fn(async () => ({ ok: true } as const));
    const { quote, rerenderForRoom } = setup(onSend);
    quote();

    rerenderForRoom('room-b');
    expect(screen.queryByRole('group', { name: 'Quote from 赵敏' })).not.toBeInTheDocument();
    quote({ ...quoted, id: 'turn-2', preview: '另一个房间的引用', text: '另一个房间的引用' });
    expect(screen.getByText('另一个房间的引用')).toBeInTheDocument();

    rerenderForRoom('room-a');
    expect(screen.getByText('建议先做 A 再验证 B')).toBeInTheDocument();
  });
});
