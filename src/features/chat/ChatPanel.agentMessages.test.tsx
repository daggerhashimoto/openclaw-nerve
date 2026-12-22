/** Messages between two agents, from history rows to the screen. */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { forwardRef } from 'react';
import { MarkdownRenderer } from '@/features/markdown/MarkdownRenderer';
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

vi.mock('@/features/markdown/MarkdownRenderer', async importOriginal => {
  const { MarkdownRenderer } = await importOriginal<{ MarkdownRenderer: typeof import('@/features/markdown/MarkdownRenderer').MarkdownRenderer }>();
  return { MarkdownRenderer: vi.fn(MarkdownRenderer) };
});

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
const sent = (result: Record<string, unknown> | string, message = LONG): ChatMessage => ({
  role: 'assistant', timestamp: at, __openclaw: { id: 's' }, content: [
    { type: 'toolcall', id: 'a', name: 'exec', arguments: { command: 'ls' } },
    { type: 'toolcall', id: 'b', name: 'mcp__openclaw__sessions_send', arguments: { sessionKey: 'agent:linus:main', message, description: 'Please ship it' } },
    { type: 'tool_result', tool_use_id: 'b', is_error: typeof result === 'string', content: typeof result === 'string' ? result : JSON.stringify(result) },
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

  it('keeps a search match in the summary in view when it opens the message', async () => {
    const { rerender } = render(panel([received(linus.key!, LONG, 'The fix is live')]));
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    rerender(panel([received(linus.key!, LONG, 'The fix is live')], undefined, { searchOpen: true }));
    fireEvent.change(await screen.findByPlaceholderText(/search/i), { target: { value: 'fix is live' } });
    const [plate] = plates();
    await vi.waitFor(() => expect(plate.querySelector('mark')).toHaveTextContent('fix is live'));
    expect(await within(plate).findByText(/The whole report/)).toBeInTheDocument();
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
    rerender(panel([received(tuna, 'Hi')], [{ ...kim, identityName: 'Kimi' }, { key: tuna, identityName: 'Tuna' } as Session]));
    expect(screen.getByText('Kimi')).toBeInTheDocument();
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

  // Results as the sessions_send output schema of OpenClaw 2026.12.17 describes them.
  const ref = { runId: 'r', sessionKey: 'agent:linus:main' };
  const held = (acceptance: string) => ({ retained: false, acceptance, plugins: ['p'], why: 'collector' });
  it.each<[string, string, Record<string, unknown> | string]>([
    ['Not delivered', 'a refused send', { ...ref, status: 'forbidden', error: 'Not allowed.' }],
    ['Not delivered', 'a send that failed', { ...ref, status: 'error', error: 'queue_message_failed: tool timed out' }],
    ['Not delivered', 'a send the gateway did not keep', { ...ref, status: 'error', error: 'Not retained.', selfHold: held('not_accepted') }],
    ['Delivery unknown', 'a call that timed out', { ...ref, status: 'error', error: 'sessions_send timed out; the message may have been accepted.' }],
    ['Delivery unknown', 'an unsure gateway', { ...ref, status: 'error', error: 'Outcome unknown; do not resend.', selfHold: held('uncertain') }],
    ['Delivery unknown', 'a call that was cut off', { status: 'error', tool: 'sessions_send', error: 'Aborted.' }],
    ['Delivery unknown', 'a lost connection', 'Connection closed.'],
    ['No answer', 'a run that failed after it got the message', { ...ref, status: 'error', error: 'Agent error.', sentBeforeError: true }],
    ['No answer', 'an answer that took too long', { ...ref, status: 'timeout', error: 'Agent run timed out.', sentBeforeError: true }],
  ])('says %s for %s, and why', (label, _, result) => {
    const { container } = render(panel([sent(result)]));
    const reason = typeof result === 'string' ? result : result.error as string;
    expect(screen.getByText(reason)).toBeInTheDocument();
    for (const other of ['Not delivered', 'Delivery unknown', 'No answer']) {
      expect(screen.queryAllByText(other)).toHaveLength(other === label ? 1 : 0);
    }
    expect(screen.getByRole('button', { name: new RegExp(`^Kim to Linus, .*, ${label}$`) })).toBeInTheDocument();
    expect(container.querySelector('[data-agent-message] .pane')).toHaveAttribute('data-state', label === 'Not delivered' ? 'error' : 'off');
  });

  it.each([
    { ...ref, status: 'accepted' }, { ...ref, status: 'accepted', replyWait: { status: 'unavailable', reason: 'Read it later.' } },
    { ...ref, status: 'no_reply', message: 'Finished without a reply.' }, { status: 'queued', sessionKey: ref.sessionKey, runStarted: false },
    { ...ref, status: 'pending', message: 'Held until this turn ends.' },
  ])('reports no problem for %o', result => {
    render(panel([sent(result)]));
    expect(screen.getByRole('button', { name: /^Kim to Linus, \d\d:\d\d$/ })).toBeInTheDocument();
  });

  it.each([false, true])('reads a result the gateway keeps as an entry of its own (marked failed %s)', isError => {
    const [call] = [sent({})];
    const entries = (result: Record<string, unknown>): ChatMessage[] => [
      { ...call, content: [{ type: 'toolCall', id: 'b', name: 'sessions_send', arguments: { agentId: 'linus', message: LONG, description: 'Please ship it' } }] },
      { role: 'toolResult', toolCallId: 'b', toolName: 'sessions_send', isError, content: [{ type: 'text', text: JSON.stringify(result) }], timestamp: at + 1 },
    ] as ChatMessage[];
    const { rerender } = render(panel(entries({ ...ref, status: 'error', error: 'queue_message_failed' })));
    expect(screen.getByText('Not delivered')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Linus’s chat' })).toBeInTheDocument();
    rerender(panel(entries({ ...ref, status: 'ok', reply: 'On it.' })));
    expect(screen.queryByText('Not delivered')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show message' }));
    expect(screen.getByText('On it.')).toBeInTheDocument();
    expect(document.querySelectorAll('.msg')).toHaveLength(1);
  });

  it('shows the pictures and charts of a sent message as it does for a received one', async () => {
    const words = 'The plot:\n\n![Plot](https://example.com/plot.png)\n\n[chart:{"type":"bar","title":"Load","data":{"labels":["a"],"values":[1]}}]';
    const { rerender } = render(panel([received(linus.key!, words)]));
    expect(await screen.findByText('The plot:')).toBeInTheDocument();
    const shown = () => [plates()[0].querySelectorAll('.msg-content img').length, plates()[0].textContent?.includes('[chart:')];
    const asReceived = shown();
    expect(asReceived).toEqual([1, false]);
    rerender(panel([sent({ ...ref, status: 'accepted' }, words)]));
    expect(await screen.findByText('The plot:')).toBeInTheDocument();
    expect(shown()).toEqual(asReceived);
  });

  it('shows an answer that came back with the call', () => {
    render(panel([sent({ status: 'ok', reply: 'On it.', sessionKey: linus.key })]));
    fireEvent.click(screen.getByRole('button', { name: 'Show message' }));
    expect(screen.getByText('Linus answered')).toBeInTheDocument();
    expect(screen.getByText('On it.')).toBeInTheDocument();
  });

  it('does not draw ordinary replies again when only the session list changes', async () => {
    const replies = [1, 2, 3].map((n): ChatMessage => ({ role: 'assistant', content: 'Reply ' + n, timestamp: at + n, __openclaw: { id: 'n' + n } }));
    const rows = processChatMessages(replies);
    const view = (sessions: Session[]) => panel([], sessions, { messages: rows, onOpenSession: () => {} });
    const { rerender } = render(view([kim, linus]));
    expect(await screen.findByText('Reply 3')).toBeInTheDocument();
    vi.mocked(MarkdownRenderer).mockClear();
    rerender(view([kim, { ...linus, totalTokens: 5 } as Session]));
    expect(MarkdownRenderer).not.toHaveBeenCalled();
  });
});
