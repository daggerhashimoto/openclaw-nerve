import { useRef, useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createInlineReplies } from '../useInlineReplies';
import { AskBox } from './AskBox';
import { ReplyField } from './ReplyField';

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    sessions: [{ sessionKey: 'agent:ada:main', label: 'Ada' }],
    identityNames: { ada: 'Ada', bo: 'Bo' }, agentName: 'Atlas', currentSession: 'agent:ada:main', sessionsReady: true,
  }),
}));
vi.mock('./Dictation', () => ({ Dictation: () => null }));
vi.mock('./deskEnv', () => ({
  useDeskEnv: () => ({ replies: config, person: () => ({ letters: 'A' }), compact: false }),
}));

const store = createInlineReplies({ rpc: vi.fn(), subscribe: vi.fn() });
const send = vi.spyOn(store, 'send').mockResolvedValue(true);
const config = { store, connected: true, connecting: false };
const target = { sessionKey: 'agent:ada:main', agentId: 'ada', name: 'Ada' };
const select = vi.fn();

function Composer({ secret = false, replying = false, recipients = [target] }: {
  secret?: boolean;
  replying?: boolean;
  recipients?: readonly typeof target[];
}) {
  const [draft, setDraft] = useState('');
  const latest = useRef('');
  return (
    <AskBox
      active target={recipients[0]} targets={recipients} onSelectTarget={select}
      ownerMissing={false} questionChanged={false} privateDraft={false} questionBusy={false}
      replying={replying} secret={secret} draft={draft} loading={false} main
      onDraftChange={(text) => { latest.current = text; setDraft(text); }}
      readDraft={() => latest.current}
    />
  );
}

function type(text: string, caret = text.length) {
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.select(input, { target: { selectionStart: caret, selectionEnd: caret } });
  return input;
}

describe('Desk composer references', () => {
  beforeEach(() => { send.mockClear(); select.mockClear(); });

  it('discloses full recipient names with the same long prefix without changing the draft destination', () => {
    const prefix = 'The exceptionally long desktop automation agent for ';
    const first = { ...target, name: prefix + 'planning' };
    const second = { sessionKey: 'agent:bo:main', agentId: 'bo', name: prefix + 'reviews' };
    render(<Composer recipients={[first, second]} />);
    const trigger = screen.getByRole('button', { name: `Ask ${first.name}, change agent` });
    expect(within(trigger).getByTitle(first.name)).toHaveTextContent(first.name);
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const picker = screen.getByRole('listbox', { name: 'Who gets it' });
    const selected = within(picker).getByRole('option', { name: first.name, selected: true });
    const other = within(picker).getByRole('option', { name: second.name });
    for (const label of [within(selected).getByText(first.name), within(other).getByText(second.name)]) {
      expect(label).toBeVisible();
      expect(label).toHaveClass('whitespace-normal', '[overflow-wrap:anywhere]');
      expect(label).not.toHaveClass('truncate');
    }
    expect(select).not.toHaveBeenCalled();
    const search = screen.getByRole('combobox', { name: 'Search agents' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(select).toHaveBeenCalledExactlyOnceWith(second.sessionKey);
    expect(send).not.toHaveBeenCalled();
  });

  it('completes an agent outside the destination list, preserving punctuation, caret and recipient', async () => {
    render(<Composer />);
    const input = type('ask @b, please', 6);
    fireEvent.click(await screen.findByRole('option', { name: '@bo' }));
    expect(input.value).toBe('ask @bo, please');
    expect(input.selectionStart).toBe(7);
    expect(select).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(send).toHaveBeenCalledWith(target.sessionKey, 'ask @bo, please', 'board'));
  });

  it.each([true, false])('keeps answer text out of the mirror and menu (secret: %s)', (secret) => {
    const { container } = render(<Composer replying secret={secret} />);
    fireEvent.change(screen.getByLabelText('Reply to Ada'), { target: { value: '/status @ada' } });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(container.querySelector('.pill-mirror')).not.toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
  });

  it('decorates recognized commands and mentions without altering the native value', () => {
    const { container } = render(<Composer />);
    const input = type('/status for @ada or @unknown');
    expect([...container.querySelectorAll('.pill')].map((pill) => pill.textContent)).toEqual(['/status', '@ada']);
    expect(input.value).toBe('/status for @ada or @unknown');
  });

  it('completes an inline reply on Enter and sends only on a separate Enter', async () => {
    render(<ReplyField config={config} sessionKey="agent:bo:main" name="Bo" verb="Nudge" />);
    const input = type('ping @ad');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('ping @ada ');
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(send).toHaveBeenCalledWith('agent:bo:main', 'ping @ada ', 'item'));
  });

  it('dismisses the menu before closing the inline reply', () => {
    const close = vi.fn();
    render(<ReplyField config={config} sessionKey="agent:bo:main" name="Bo" onClose={close} />);
    const input = type('ping @a');
    expect(screen.getByRole('listbox', { name: 'Agent mentions' })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(input.value).toBe('ping @a');
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(close).toHaveBeenCalledOnce();
  });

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
