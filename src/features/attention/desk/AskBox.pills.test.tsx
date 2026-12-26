import { useRef, useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AskBox } from './AskBox';

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    sessions: [{ sessionKey: 'agent:ada:main', label: 'Ada' }],
    identityNames: { ada: 'Ada', bo: 'Bo' },
    agentName: 'Atlas',
    currentSession: 'agent:ada:main',
    sessionsReady: true,
  }),
}));

const { send, config } = vi.hoisted(() => {
  const send = vi.fn(async () => true);
  return { send, config: { store: { send }, connected: true, connecting: false } };
});

vi.mock('./deskEnv', () => ({
  useDeskEnv: () => ({ replies: config, person: () => ({ letters: 'A' }), compact: false }),
}));
vi.mock('../useInlineReplies', () => ({ useReplyBusy: () => false, useInlineReply: () => null }));

const target = { sessionKey: 'agent:ada:main', agentId: 'ada', name: 'Ada' };

function Composer({ secret = false }: { secret?: boolean }) {
  const [draft, setDraft] = useState('');
  const latest = useRef('');
  return (
    <AskBox
      active={false} target={target} targets={[target]} onSelectTarget={vi.fn()}
      ownerMissing={false} questionChanged={false} privateDraft={false} questionBusy={false}
      replying={false} secret={secret} draft={draft} loading={false} main={true}
      onDraftChange={(text) => { latest.current = text; setDraft(text); }}
      readDraft={() => latest.current}
    />
  );
}

describe('Desk mention completion', () => {
  beforeEach(() => send.mockClear());

  it('completes with the current roster without sending or changing the selected destination', async () => {
    render(<Composer />);
    const input = screen.getByLabelText('Ask Ada') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'ask @ad, please' } });
    fireEvent.select(input, { target: { selectionStart: 7, selectionEnd: 7 } });
    fireEvent.click(await screen.findByRole('option', { name: '@ada' }));
    expect(input.value).toBe('ask @ada, please');
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(send).toHaveBeenCalledWith('agent:ada:main', 'ask @ada, please', 'board'));
  });

  it('does not expose agent names or pill mirrors while writing a private answer', () => {
    const { container } = render(<Composer secret />);
    fireEvent.change(screen.getByLabelText('Ask Ada'), { target: { value: '@ada' } });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(container.querySelector('.pill-mirror')).not.toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
  });

  it('names an agent the roster knows even when no destination reaches it', async () => {
    render(<Composer />);
    const input = screen.getByLabelText('Ask Ada') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'ask @b' } });
    fireEvent.select(input, { target: { selectionStart: 6, selectionEnd: 6 } });
    fireEvent.click(await screen.findByRole('option', { name: '@bo' }));
    expect(input.value).toBe('ask @bo ');
    expect(send).not.toHaveBeenCalled();
  });
});
