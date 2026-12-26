import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayEvent } from '@/types';
import { InputBar, resetInputBarComposerSnapshotForTests } from '../InputBar';
import { composerDraftFor } from '../composerDrafts';

const room = 'agent:main:chat';
const listeners = new Set<(event: GatewayEvent) => void>();
const gateway = {
  connectionState: 'connected', connectionEpoch: 1, methods: new Set<string>(), rpc: vi.fn(),
  subscribe(handler: (event: GatewayEvent) => void) {
    listeners.add(handler);
    return () => { listeners.delete(handler); };
  },
};
const session = { currentSession: room, sessions: [{ key: room, sessionId: 'one' }] };
const voice = { voiceState: 'idle', clearError: vi.fn() };
vi.mock('@/contexts/GatewayContext', () => ({
  useGatewayOptional: () => gateway,
  useGatewayMethod: (method: string) => gateway.methods.has(method),
  useGatewayAttachmentPolicy: () => null,
}));
vi.mock('@/contexts/SessionContext', () => ({ useSessionContext: () => session }));
vi.mock('@/contexts/SettingsContext', () => ({ useSettings: () => ({}) }));
vi.mock('@/features/voice/useVoiceInput', () => ({ useVoiceInput: () => voice }));

function emit(payload: Record<string, unknown>, event = 'chat') {
  return act(async () => {
    for (const handler of listeners) handler({ type: 'event', event, payload: { sessionKey: room, ...payload } });
  });
}
const final = (runId: string) => emit({ state: 'final', runId });
const input = () => screen.getByLabelText('Message input') as HTMLTextAreaElement;
const suggestion = () => screen.queryByRole('group', { name: 'Suggested reply' });

beforeEach(() => {
  resetInputBarComposerSnapshotForTests();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  gateway.methods = new Set(['chat.predict']);
  gateway.rpc.mockReset().mockResolvedValue({ text: '  What changed?  ' });
  session.currentSession = room;
  session.sessions = [{ key: room, sessionId: 'one' }];
  voice.voiceState = 'idle';
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('composer predictions', () => {
  it('requires an advertised method and a visible new final in the current chat, then waits for idle', async () => {
    gateway.methods.clear();
    const send = vi.fn();
    const view = render(<InputBar onSend={send} />);
    await final('unsupported');
    gateway.methods.add('chat.predict');
    view.rerender(<InputBar onSend={send} />);
    await emit({ state: 'final', runId: 'other', sessionKey: 'elsewhere' });
    await final('inject-notice');
    await emit({ state: 'aborted', runId: 'cancelled' });
    await emit({ isHeartbeat: true, runId: 'pulse' }, 'agent');
    await final('pulse');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await final('hidden');
    visibility.mockRestore();
    view.rerender(<InputBar state="working" onSend={send} />);
    await final('reply');
    expect(gateway.rpc).not.toHaveBeenCalled();
    view.rerender(<InputBar onSend={send} />);
    await final('reply');
    expect(gateway.rpc.mock.calls).toEqual([['chat.predict', { sessionKey: room, runId: 'reply' }]]);
    expect(screen.getByText('What changed?')).toBeVisible();
    fireEvent.click(screen.getByLabelText('Dismiss suggestion'));
    await final('reply');
    expect(suggestion()).toBeNull();
    expect(input().value).toBe('');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['click', 'Tab'])('puts the suggestion in the editable draft by %s, never sends', async how => {
    const send = vi.fn();
    render(<InputBar onSend={send} />);
    await final('reply');
    fireEvent.keyDown(input(), { key: 'Tab', shiftKey: true });
    expect(input().value).toBe('');
    if (how === 'click') fireEvent.click(screen.getByText('What changed?'));
    else expect(fireEvent.keyDown(input(), { key: 'Tab' })).toBe(false);
    expect(suggestion()).toBeNull();
    expect(input()).toHaveFocus();
    expect(input().value).toBe('What changed?');
    expect(composerDraftFor(room).read().text).toBe('What changed?');
    expect(send).not.toHaveBeenCalled();
  });

  it('does not replace even an uncommitted textarea edit, or resurrect a stale result after erasing a draft', async () => {
    render(<InputBar onSend={vi.fn()} />);
    await final('reply');
    input().value = 'my words';
    fireEvent.keyDown(input(), { key: 'Tab' });
    expect(input().value).toBe('my words');
    fireEvent.input(input(), { target: { value: '' } });
    const { promise, resolve: finish } = Promise.withResolvers<unknown>();
    gateway.rpc.mockReturnValueOnce(promise);
    await final('pending');
    fireEvent.input(input(), { target: { value: '/mo' } });
    await final('slash');
    fireEvent.input(input(), { target: { value: '' } });
    await act(async () => finish({ text: 'Late' }));
    expect(gateway.rpc).toHaveBeenCalledTimes(2);
    expect(suggestion()).toBeNull();
  });

  it('retires visible and in-flight suggestions when work resumes without a chat frame', async () => {
    const send = vi.fn();
    const view = render(<InputBar onSend={send} />);
    await final('shown');
    expect(suggestion()).toBeVisible();
    view.rerender(<InputBar state="working" onSend={send} />);
    view.rerender(<InputBar onSend={send} />);
    expect(suggestion()).toBeNull();

    const { promise, resolve } = Promise.withResolvers<unknown>();
    gateway.rpc.mockReturnValueOnce(promise);
    await final('pending');
    view.rerender(<InputBar state="working" onSend={send} />);
    view.rerender(<InputBar onSend={send} />);
    await act(async () => resolve({ text: 'Late' }));
    expect(suggestion()).toBeNull();
    expect(gateway.rpc).toHaveBeenCalledTimes(2);
  });

  it('invalidates the old run on another final, a new user message or replacement session', async () => {
    const { promise, resolve: finish } = Promise.withResolvers<unknown>();
    gateway.rpc.mockReturnValueOnce(promise);
    const send = vi.fn();
    const view = render(<InputBar onSend={send} />);
    await final('old');
    await final('new');
    await act(async () => finish({ text: 'Old response' }));
    expect(screen.getByText('What changed?')).toBeVisible();
    await emit({ message: { role: 'user', content: 'elsewhere' } }, 'session.message');
    expect(suggestion()).toBeNull();
    await final('next');
    session.sessions = [{ key: room, sessionId: 'two' }];
    view.rerender(<InputBar onSend={send} />);
    expect(suggestion()).toBeNull();
    fireEvent.keyDown(input(), { key: 'Tab' });
    expect(input().value).toBe('');
  });

  it('disables predictions for folded questions and retires an in-flight suggestion when disabled', async () => {
    const send = vi.fn();
    const view = render(<InputBar onSend={send} predictionsDisabled />);
    await final('folded');
    expect(gateway.rpc).not.toHaveBeenCalled();

    view.rerender(<InputBar onSend={send} />);
    await final('visible');
    expect(suggestion()).toBeVisible();
    view.rerender(<InputBar onSend={send} predictionsDisabled />);
    expect(suggestion()).toBeNull();

    const { promise, resolve } = Promise.withResolvers<unknown>();
    gateway.rpc.mockReturnValueOnce(promise);
    view.rerender(<InputBar onSend={send} />);
    await final('pending');
    view.rerender(<InputBar onSend={send} predictionsDisabled />);
    await act(async () => resolve({ text: 'Late suggestion' }));
    expect(suggestion()).toBeNull();
    expect(input().value).toBe('');
    expect(send).not.toHaveBeenCalled();
  });

  it('never requests for private answers, voice, composition or a hidden pane; refusals and empty results stay quiet', async () => {
    const send = vi.fn();
    const view = render(<InputBar onSend={send} question={{
      id: 'private', text: 'answer', secret: true, busy: false, locked: false, ready: true,
      label: 'Submit answer', write: vi.fn(), next: vi.fn(), take: () => false,
    }} />);
    await final('private');
    voice.voiceState = 'transcribing';
    view.rerender(<InputBar onSend={send} />);
    await final('voice');
    voice.voiceState = 'idle';
    view.rerender(<InputBar onSend={send} backEnabled={false} />);
    await final('hidden');
    view.rerender(<InputBar onSend={send} />);
    fireEvent.compositionStart(input());
    await final('ime');
    fireEvent.compositionEnd(input());
    expect(gateway.rpc).not.toHaveBeenCalled();
    gateway.rpc.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce({ text: null });
    await final('refused');
    await final('disabled');
    expect(suggestion()).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});
