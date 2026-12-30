/** Messages between two agents, from history rows to the screen. */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { forwardRef } from 'react';
import { AgentIdentityProvider } from '@/features/identity/agentIdentity';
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

const forgeAvatar = '/api/agent-avatar?path=%2Favatar%2Fforge';
const icons = { forge: { avatarUrl: forgeAvatar }, mint: { emoji: '🌿' } };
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
    { type: 'toolcall', id: 'b', name: 'mcp__openclaw__sessions_send', arguments: { sessionKey: 'agent:forge:main', message, description: 'Please ship it' } },
    { type: 'tool_result', tool_use_id: 'b', is_error: typeof result === 'string', content: typeof result === 'string' ? result : JSON.stringify(result) },
  ],
} as ChatMessage);

const atlas = { key: 'agent:main:main', identityName: 'Atlas' } as Session;
const forge = { key: 'agent:forge:main', identityName: 'Forge' } as Session;
const describeIn = (sessions: Session[]): DescribeParty => who => describeAgentParty(who, sessions, 'Agent');
const openChat = vi.fn();
const panel = (messages: ChatMessage[], sessions = [atlas, forge], props = {}) => (
  <ChatPanel messages={processChatMessages(messages)} onSend={() => {}} onAbort={() => {}} isGenerating={false}
    stream={{ html: '', isRecovering: false, recoveryReason: null }} roomKey="agent:main:main" agentName="Atlas (main)" historyLoaded
    describeParty={describeIn(sessions)} onOpenSession={openChat} {...props} />
);
const openWork = () => {
  const line = document.querySelector<HTMLElement>('.work-press');
  if (line?.getAttribute('aria-expanded') === 'false') fireEvent.click(line);
};
/** The step of a sent message, with the work it stands in opened. */
const sentStep = () => {
  openWork();
  return screen.getAllByRole('listitem').find((step) => step.textContent?.includes('Sent a message')) as HTMLElement;
};
const openSent = () => fireEvent.click(within(sentStep()).getByRole('button', { name: /^Sent a message to Forge/ }));

describe('messages between agents', () => {
  it('names the sender under what it asked, not this chat’s agent', async () => {
    render(panel([received(forge.key!, 'It is live.'), { role: 'assistant', content: 'Good.', timestamp: at + 1000 }]));
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('It is live.');
    const from = screen.getByRole('button', { name: 'From Forge' });
    expect(within(from).getByText('F')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('button', { name: /^Show/ })).toBeNull();
    expect(await screen.findByText('Good.')).toBeInTheDocument();
  });

  it('starts a long message folded to the sender’s summary and opens it', async () => {
    render(<AgentIdentityProvider value={icons}>{panel([received(forge.key!, LONG, 'The fix is live')])}</AgentIdentityProvider>);
    const avatar = () => within(screen.getByRole('button', { name: 'From Forge' })).getByAltText('');
    expect(avatar()).toHaveAttribute('src', forgeAvatar);
    expect(screen.getByText('The fix is live')).toBeInTheDocument();
    expect(screen.queryByText(/The whole report/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show message' }));
    expect(await screen.findByText(/The whole report/)).toBeInTheDocument();
    expect(avatar()).toHaveAttribute('src', forgeAvatar);
    expect(screen.queryByText('The fix is live')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(screen.getByText('The fix is live')).toBeInTheDocument();
  });

  it('distinguishes senders even when one chat is unlisted and the text names a different agent', () => {
    render(
      <AgentIdentityProvider value={icons}>
        {panel([received(forge.key!, 'Ask Mint.'), received('agent:mint:main', 'See agent:forge:main.')])}
      </AgentIdentityProvider>,
    );
    expect(within(screen.getByRole('button', { name: 'From Forge' })).getByAltText('')).toHaveAttribute('src', forgeAvatar);
    expect(within(screen.getByText('From Mint')).getByText(icons.mint.emoji)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'From Mint' })).toBeNull();
  });

  it('keeps a search match in the summary in view when it opens the message', async () => {
    const { rerender } = render(panel([received(forge.key!, LONG, 'The fix is live')]));
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    rerender(panel([received(forge.key!, LONG, 'The fix is live')], undefined, { searchOpen: true }));
    fireEvent.change(await screen.findByPlaceholderText(/search/i), { target: { value: 'fix is live' } });
    const heading = screen.getByRole('heading', { level: 2 });
    await vi.waitFor(() => expect(heading).toHaveTextContent(/The whole report/));
    expect(document.querySelector('mark')).toHaveTextContent('fix is live');
  });

  it('opens the sender’s chat, and offers that only while the chat exists', () => {
    const { rerender } = render(panel([received(forge.key!, 'Hi')]));
    fireEvent.click(screen.getByRole('button', { name: 'From Forge' }));
    expect(openChat).toHaveBeenCalledWith(forge.key);
    rerender(panel([received(forge.key!, 'Hi')], [atlas]));
    expect(screen.queryByRole('button', { name: /^From/ })).toBeNull();
    expect(screen.getByText('From Forge')).toBeInTheDocument();
  });

  it('takes the sender’s real name when the session list brings it', () => {
    const scout = 'agent:research:main';
    const { rerender } = render(panel([received(scout, 'Hi')]));
    expect(screen.getByText('From Research')).toBeInTheDocument();
    rerender(panel([received(scout, 'Hi')], [atlas, { key: scout, identityName: 'Scout' } as Session]));
    expect(screen.getByText('From Scout')).toBeInTheDocument();
  });

  it('shows a sent message as a step, and the whole of it when pressed', () => {
    render(panel([sent({ status: 'accepted', sessionKey: forge.key })]));
    expect(sentStep()).toHaveTextContent('Sent a message to Forge Please ship it');
    expect(sentStep()).toHaveAttribute('data-state', 'done');
    openSent();
    expect(within(sentStep()).getByRole('button', { name: /^Open Forge’s chat/ })).toBeInTheDocument();
    expect(sentStep()).not.toHaveTextContent('sessionKey');
  });

  // Results as the sessions_send output schema of OpenClaw 2026.12.17 describes them.
  const ref = { runId: 'r', sessionKey: 'agent:forge:main' };
  const held = (acceptance: string) => ({ retained: false, acceptance, plugins: ['p'], why: 'collector' });
  it.each<[string, string, Record<string, unknown> | string]>([
    ['not delivered', 'a refused send', { ...ref, status: 'forbidden', error: 'Not allowed.' }],
    ['not delivered', 'a send that failed', { ...ref, status: 'error', error: 'queue_message_failed: tool timed out' }],
    ['not delivered', 'a send the gateway did not keep', { ...ref, status: 'error', error: 'Not retained.', selfHold: held('not_accepted') }],
    ['delivery unknown', 'a call that timed out', { ...ref, status: 'error', error: 'sessions_send timed out; the message may have been accepted.' }],
    ['delivery unknown', 'an unsure gateway', { ...ref, status: 'error', error: 'Outcome unknown; do not resend.', selfHold: held('uncertain') }],
    ['delivery unknown', 'a call that was cut off', { status: 'error', tool: 'sessions_send', error: 'Aborted.' }],
    ['delivery unknown', 'a lost connection', 'Connection closed.'],
    ['no answer', 'a run that failed after it got the message', { ...ref, status: 'error', error: 'Agent error.', sentBeforeError: true }],
    ['no answer', 'an answer that took too long', { ...ref, status: 'timeout', error: 'Agent run timed out.', sentBeforeError: true }],
  ])('says %s for %s, and why', (label, _, result) => {
    render(panel([sent(result)]));
    const step = sentStep();
    openSent();
    const reason = typeof result === 'string' ? result : result.error as string;
    expect(screen.getByText(reason)).toBeInTheDocument();
    for (const other of ['not delivered', 'delivery unknown', 'no answer']) {
      expect(screen.queryAllByText(other)).toHaveLength(other === label ? 1 : 0);
    }
    expect(step).toHaveAttribute('data-state', label === 'not delivered' ? 'failed' : 'done');
  });

  it.each([
    { ...ref, status: 'accepted' }, { ...ref, status: 'accepted', replyWait: { status: 'unavailable', reason: 'Read it later.' } },
    { ...ref, status: 'no_reply', message: 'Finished without a reply.' }, { status: 'queued', sessionKey: ref.sessionKey, runStarted: false },
    { ...ref, status: 'pending', message: 'Held until this turn ends.' },
  ])('reports no problem for %o', result => {
    render(panel([sent(result)]));
    expect(within(sentStep()).getByRole('button', { name: 'Sent a message to Forge' })).toBeInTheDocument();
    expect(within(sentStep()).getByText('Please ship it')).toBeInTheDocument();
  });

  it.each([false, true])('reads a result the gateway keeps as an entry of its own (marked failed %s)', isError => {
    const [call] = [sent({})];
    const entries = (result: Record<string, unknown>): ChatMessage[] => [
      { ...call, content: [{ type: 'toolCall', id: 'b', name: 'sessions_send', arguments: { agentId: 'forge', message: LONG, description: 'Please ship it' } }] },
      { role: 'toolResult', toolCallId: 'b', toolName: 'sessions_send', isError, content: [{ type: 'text', text: JSON.stringify(result) }], timestamp: at + 1 },
    ] as ChatMessage[];
    const { rerender } = render(panel(entries({ ...ref, status: 'error', error: 'queue_message_failed' })));
    expect(sentStep()).toHaveTextContent('not delivered');
    openSent();
    expect(screen.getByRole('button', { name: /^Open Forge’s chat/ })).toBeInTheDocument();
    rerender(panel(entries({ ...ref, status: 'ok', reply: 'On it.' })));
    expect(screen.queryByText('not delivered')).toBeNull();
    expect(screen.getByText('On it.')).toBeInTheDocument();
  });

  it('shows the pictures and charts of a sent message as it does for a received one', async () => {
    const words = 'The plot:\n\n![Plot](https://example.com/plot.png)\n\n[chart:{"type":"bar","title":"Load","data":{"labels":["a"],"values":[1]}}]';
    const { rerender } = render(panel([received(forge.key!, words)]));
    expect(await screen.findByText('The plot:')).toBeInTheDocument();
    const shown = () => [document.querySelectorAll('.turn-picture').length, document.body.textContent?.includes('[chart:')];
    expect(shown()).toEqual([1, false]);
    rerender(panel([sent({ ...ref, status: 'accepted' }, words)]));
    openSent();
    expect(await screen.findByText('The plot:')).toBeInTheDocument();
    expect(shown()).toEqual([1, false]);
  });

  it('shows an answer that came back with the call', () => {
    render(
      <AgentIdentityProvider value={icons}>
        {panel([sent({ status: 'ok', reply: 'On it.', sessionKey: forge.key })])}
      </AgentIdentityProvider>,
    );
    const sentLabel = within(sentStep()).getByRole('button', { name: 'Sent a message to Forge' });
    expect(within(sentLabel).getByAltText('')).toHaveAttribute('src', forgeAvatar);
    fireEvent.click(sentLabel);
    expect(within(screen.getByText('Forge answered')).getByAltText('')).toHaveAttribute('src', forgeAvatar);
    expect(screen.getByText('On it.')).toBeInTheDocument();
  });

  it('does not draw ordinary replies again when only the session list changes', async () => {
    const replies = [1, 2, 3].map((n): ChatMessage => ({ role: 'assistant', content: 'Reply ' + n, timestamp: at + n, __openclaw: { id: 'n' + n } }));
    const rows = processChatMessages(replies);
    const view = (sessions: Session[]) => panel([], sessions, { messages: rows, onOpenSession: () => {} });
    const { rerender } = render(view([atlas, forge]));
    expect(await screen.findByText('Reply 3')).toBeInTheDocument();
    vi.mocked(MarkdownRenderer).mockClear();
    rerender(view([atlas, { ...forge, totalTokens: 5 } as Session]));
    expect(MarkdownRenderer).not.toHaveBeenCalled();
  });
});
