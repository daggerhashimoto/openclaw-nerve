/** Messages between two agents, from history rows to the screen. */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { forwardRef } from 'react';
import type { ChatMessage, Session } from '@/types';
import { describeAgentParty } from './agentMessages';
import { processChatMessages } from './operations/loadHistory';
import { ChatPanel, type DescribeParty } from './ChatPanel';

vi.mock('./InputBar', () => ({
  InputBar: forwardRef(function InputBarStub() {
    return <div data-testid="input-bar" />;
  }),
}));
vi.mock('./components/useModelEffort', () => ({
  useModelEffort: () => ({
    modelOptions: [], effortOptions: [], selectedModel: '', selectedEffort: '', selectedEffortLabel: '',
    handleModelChange: vi.fn(), handleEffortChange: vi.fn(), controlsDisabled: true, uiError: null,
  }),
}));

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as unknown as typeof IntersectionObserver;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

const LONG = 'The whole report. ' + 'Detail. '.repeat(80);
const at = Date.UTC(2026, 11, 22, 3, 46);
const received = (sender: string, content: string, summary?: string): ChatMessage => ({
  role: 'assistant', content, timestamp: at, __openclaw: { id: 'r-' + sender },
  provenance: { kind: 'inter_session', sourceSessionKey: sender, sourceTool: 'sessions_send', sourceSummary: summary },
  senderSession: { sessionKey: sender, agentId: sender.split(':')[1] },
});
const sent = (result: Record<string, unknown>): ChatMessage => ({
  role: 'assistant', timestamp: at, __openclaw: { id: 's' }, content: [
    { type: 'toolcall', id: 'a', name: 'exec', arguments: { command: 'ls' } },
    { type: 'toolcall', id: 'b', name: 'mcp__openclaw__sessions_send', arguments: { sessionKey: 'agent:linus:main', message: LONG, description: 'Please ship it' } },
    { type: 'tool_result', tool_use_id: 'b', content: JSON.stringify(result) },
  ],
} as ChatMessage);

const kim = { key: 'agent:main:main', identityName: 'Kim' } as Session;
const linus = { key: 'agent:linus:main', identityName: 'Linus' } as Session;
const hues: Record<string, string> = { main: '#ee6688', linus: '#66bbaa' };
const describeIn = (sessions: Session[]): DescribeParty => who => {
  const party = describeAgentParty(who, sessions, 'Agent');
  return { ...party, hue: party.agentId && hues[party.agentId] };
};
const openChat = vi.fn();
const panel = (messages: ChatMessage[], sessions = [kim, linus], props = {}) => (
  <ChatPanel messages={processChatMessages(messages)} onSend={() => {}} onAbort={() => {}} isGenerating={false}
    stream={{ html: '', isRecovering: false, recoveryReason: null }} roomKey="agent:main:main" agentName="Kim (main)" historyLoaded
    describeParty={describeIn(sessions)} onOpenSession={openChat} {...props} />
);
const plates = () => [...document.querySelectorAll<HTMLElement>('[data-agent-message]')];

describe('messages between agents', () => {
  it.each([false, true])('names the sender, not this chat’s agent (night %s)', async night => {
    render(panel([received(linus.key!, 'It is live.'), { role: 'assistant', content: 'Good.', timestamp: at + 1000 }], undefined, { night }));
    const [plate, ...others] = plates();
    expect(others).toEqual([]);
    expect(within(plate).getByRole('button', { name: /^Linus to Kim/ })).toBeInTheDocument();
    expect(within(plate).getByText('Linus').getAttribute('style')).toContain(hues.linus);
    expect(within(plate).getByText('Kim').getAttribute('style')).toContain(hues.main);
    expect(within(plate).queryByText('Kim (main)')).toBeNull();
    expect(await within(plate).findByText('It is live.')).toBeInTheDocument();
    expect(within(plate).queryByRole('button', { name: /^Show/ })).toBeNull();
    expect(await screen.findByText('Good.')).toBeInTheDocument();
    expect(screen.getAllByText('Kim (main)', { selector: '.msg-speaker' })).toHaveLength(1);
  });

  it('starts a long message folded to the sender’s summary and opens it', async () => {
    render(panel([received(linus.key!, LONG, 'The fix is live')]));
    expect(screen.getByText('The fix is live')).toBeInTheDocument();
    expect(screen.queryByText(/The whole report/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show message' }));
    expect(await screen.findByText(/The whole report/)).toBeInTheDocument();
    expect(screen.queryByText('The fix is live')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(screen.getByText('The fix is live')).toBeInTheDocument();
  });

  it('opens the sender’s chat, and offers that only while the chat exists', () => {
    const { rerender } = render(panel([received(linus.key!, 'Hi')]));
    fireEvent.click(screen.getByRole('button', { name: 'Open Linus’s chat' }));
    expect(openChat).toHaveBeenCalledWith(linus.key);
    rerender(panel([received(linus.key!, 'Hi')], [kim]));
    expect(screen.queryByRole('button', { name: /Open/ })).toBeNull();
    expect(screen.getByText('Linus')).toBeInTheDocument();
  });

  it('takes the sender’s real name when the session list brings it', () => {
    const tuna = 'agent:lifestyle:main';
    const { rerender } = render(panel([received(tuna, 'Hi')]));
    expect(screen.getByText('Lifestyle')).toBeInTheDocument();
    rerender(panel([received(tuna, 'Hi')], [kim, { key: tuna, identityName: 'Tuna' } as Session]));
    expect(screen.getByText('Tuna')).toBeInTheDocument();
  });

  it.each([false, true])('shows a sent message as the other half, outside the tool rows (night %s)', night => {
    render(panel([sent({ status: 'accepted', sessionKey: linus.key })], undefined, { night }));
    const [plate] = plates();
    expect(plate.dataset.agentMessage).toBe('sent');
    expect(plate.closest('.tool-stack, .night-activity')).toBeNull();
    expect(within(plate).getByRole('button', { name: /^Kim to Linus/ })).toBeInTheDocument();
    expect(within(plate).getByText('Please ship it')).toBeInTheDocument();
    expect(within(plate).getByRole('button', { name: 'Open Linus’s chat' })).toBeInTheDocument();
    expect(plate).not.toHaveTextContent('sessionKey');
  });

  it.each([
    ['Not delivered', { status: 'error', error: 'queue_message_failed' }, 'queue_message_failed'],
    ['Delivery unknown', { status: 'error', error: 'sessions_send timed out; the message may have been accepted.' }, 'may have been accepted'],
  ])('says %s and why', (label, result, reason) => {
    render(panel([sent(result)]));
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(reason))).toBeInTheDocument();
  });

  it('shows an answer that came back with the call', () => {
    render(panel([sent({ status: 'ok', reply: 'On it.', sessionKey: linus.key })]));
    fireEvent.click(screen.getByRole('button', { name: 'Show message' }));
    expect(screen.getByText('Linus answered')).toBeInTheDocument();
    expect(screen.getByText('On it.')).toBeInTheDocument();
  });
});
