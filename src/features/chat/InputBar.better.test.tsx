/**
 * The Better button and card in the composer. The Gateway's plugin method is the
 * only feature switch; every run is started with `send: false`, and a rewrite only
 * ever reaches the composer for the user to read.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { InputBar, resetInputBarComposerSnapshotForTests } from './InputBar';
import { BETTER_METHOD } from './better/contract';
import { betterPollDelay, clearBetterClientState, resetBetterStateForTests, setBetterPollDelayForTests } from './better/store';
import { GatewayRequestError } from '@/lib/gatewayRequestError';

const { gatewayMock, sessionMock, voiceMock } = vi.hoisted(() => ({
  gatewayMock: {
    rpc: vi.fn(),
    connectionState: 'connected' as 'connected' | 'disconnected',
    methods: null as ReadonlySet<string> | null,
  },
  sessionMock: { currentSession: 'agent:main:chat-a' },
  voiceMock: { voiceState: 'idle' as 'idle' | 'recording' },
}));

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => gatewayMock,
  useGatewayOptional: () => gatewayMock,
  useGatewayMethod: (name: string) => gatewayMock.methods?.has(name) ?? false,
  useGatewayAttachmentPolicy: () => null,
}));

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: [], agentName: 'Agent', currentSession: sessionMock.currentSession }),
}));

vi.mock('@/features/voice/useVoiceInput', () => ({
  useVoiceInput: () => ({
    voiceState: voiceMock.voiceState,
    isStarting: false,
    interimTranscript: '',
    startRecording: vi.fn(),
    stopAndTranscribe: vi.fn(),
    discardRecording: vi.fn(),
    wakeWordEnabled: false,
    toggleWakeWord: vi.fn(),
    error: null,
    clearError: vi.fn(),
  }),
}));

vi.mock('@/hooks/useTabCompletion', () => ({
  useTabCompletion: () => ({ handleKeyDown: vi.fn(() => false), reset: vi.fn() }),
}));

vi.mock('@/hooks/useInputHistory', () => ({
  useInputHistory: () => ({
    addToHistory: vi.fn(),
    isNavigating: vi.fn(() => false),
    reset: vi.fn(),
    navigateUp: vi.fn(() => null),
    navigateDown: vi.fn(() => null),
  }),
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ liveTranscriptionPreview: false, sttInputMode: 'browser', sttProvider: 'browser' }),
}));

const STORAGE_KEY_A = 'nerve:better:agent:main:chat-a';

interface RpcCall {
  method: string;
  params: Record<string, unknown>;
}

function callLog(): RpcCall[] {
  return gatewayMock.rpc.mock.calls.map(([method, params]) => ({
    method: String(method),
    params: (params ?? {}) as Record<string, unknown>,
  }));
}

function rpcOps(): string[] {
  return callLog().map((call) => String(call.params.op));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('InputBar Better button', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    resetInputBarComposerSnapshotForTests();
    resetBetterStateForTests();
    setBetterPollDelayForTests(5);
    localStorage.clear();
    gatewayMock.rpc.mockReset();
    gatewayMock.connectionState = 'connected';
    gatewayMock.methods = new Set([BETTER_METHOD]);
    sessionMock.currentSession = 'agent:main:chat-a';
    voiceMock.voiceState = 'idle';

    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/upload-config')) {
        return { ok: true, json: async () => ({ twoModeEnabled: false, inlineEnabled: true, fileReferenceEnabled: false, inlineAttachmentMaxMb: 4 }) } as Response;
      }
      return { ok: true, json: async () => ({ language: 'en' }) } as Response;
    }) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    setBetterPollDelayForTests(null);
    vi.restoreAllMocks();
  });

  const bar = (onSend = vi.fn()) => {
    const view = render(<InputBar onSend={onSend} isGenerating={false} />);
    return { ...view, onSend };
  };
  const textarea = () => screen.getByLabelText('Message input') as HTMLTextAreaElement;
  const type = (text: string) => fireEvent.input(textarea(), { target: { value: text } });
  const betterButton = () => screen.getByLabelText('Better: deepen this draft');
  const card = () => document.querySelector('[data-better-card]') as HTMLElement | null;

  it('shows no button, makes no request and logs nothing when the Gateway did not list the method', () => {
    gatewayMock.methods = null;
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    bar();

    expect(screen.queryByLabelText('Better: deepen this draft')).toBeNull();
    expect(gatewayMock.rpc).not.toHaveBeenCalled();
    expect(spies.flatMap((spy) => spy.mock.calls)).toHaveLength(0);
  });

  it('shows the button when the method is listed, disabled until the draft has text', () => {
    bar();
    const button = betterButton();
    expect(button).toBeInTheDocument();
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('data-better-native');
    expect(button).toHaveAttribute('title', 'Better: type a prompt first');

    type('ship the thing');
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('title', 'Better: deepen this draft with the helper (read-only)');
  });

  it('rewrites the draft, offers Undo, and never sends', async () => {
    const original = '  plan the release\n\nadd tests\n';
    let activeCalls = 0;
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') {
        expect(params.input).toEqual({ prompt: original, send: false });
        return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      }
      if (params.op === 'active') {
        activeCalls += 1;
        return {
          runId: 'run-1',
          startedAt: 1,
          send: false,
          progress: {
            tools: [{ label: 'read src/features/chat/InputBar.tsx', state: activeCalls > 1 ? 'ok' : 'running' }],
            toolCount: activeCalls,
            failedCount: 0,
            done: activeCalls > 1,
          },
        };
      }
      if (params.op === 'take') return { improved: 'A deeper prompt' };
      throw new Error(`unexpected ${String(params.op)}`);
    });

    const { onSend } = bar();
    type(original);
    fireEvent.click(betterButton());

    expect(await screen.findByText('Improving your prompt')).toBeInTheDocument();
    await waitFor(() => expect(textarea().value).toBe('A deeper prompt'));
    expect(screen.getByText('Better rewrote your prompt')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(textarea().value).toBe(original);
    expect(onSend).not.toHaveBeenCalled();
    expect(callLog().some((call) => call.method === 'chat.send')).toBe(false);
  });

  it('undoes with Cmd/Ctrl+Z within the composer', async () => {
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: true } };
      if (params.op === 'take') return { improved: 'rewritten' };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('original');
    fireEvent.click(betterButton());
    await waitFor(() => expect(textarea().value).toBe('rewritten'));
    textarea().focus();

    fireEvent.keyDown(textarea(), { key: 'z', ctrlKey: true });
    expect(textarea().value).toBe('original');
  });

  it('does not replace a newer draft when Undo is clicked', async () => {
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: true } };
      if (params.op === 'take') return { improved: 'rewritten' };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('original');
    fireEvent.click(betterButton());
    await waitFor(() => expect(textarea().value).toBe('rewritten'));

    type('my own newer draft');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(textarea().value).toBe('my own newer draft');
  });

  it('starts one run per chat and starts nothing on a second press', async () => {
    const started = deferred<unknown>();
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return started.promise;
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: false } };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('first draft');
    fireEvent.click(betterButton());
    fireEvent.click(betterButton());

    expect(rpcOps().filter((op) => op === 'start')).toHaveLength(1);
    expect(betterButton()).toBeDisabled();
    expect(betterButton()).toHaveAttribute('title', 'Better is already running in this chat');
    await act(async () => { started.resolve({ runId: 'run-1', token: 'token-1', startedAt: 1 }); });
  });

  it('runs per chat: a run in another chat does not block this one', async () => {
    const starts: string[] = [];
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') {
        starts.push(String(params.sessionKey));
        return { runId: `run-${starts.length}`, token: 'token', startedAt: 1 };
      }
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: false } };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    const { rerender } = render(<InputBar onSend={vi.fn()} isGenerating={false} />);
    type('chat a draft');
    fireEvent.click(betterButton());

    sessionMock.currentSession = 'agent:main:chat-b';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    expect(textarea().value).toBe('');
    expect(betterButton()).toBeDisabled();
    type('chat b draft');
    expect(betterButton()).toBeEnabled();
    fireEvent.click(betterButton());

    expect(starts).toEqual(['agent:main:chat-a', 'agent:main:chat-b']);
  });

  it('shows the Gateway refusal when a run is already going in the chat', async () => {
    gatewayMock.rpc.mockRejectedValue(new GatewayRequestError('/better is already running; Cancel stops it.', 'INVALID_REQUEST'));
    bar();
    type('draft');
    fireEvent.click(betterButton());

    expect(await screen.findByText('Better could not finish')).toBeInTheDocument();
    expect(card()).toHaveTextContent('/better is already running; Cancel stops it.');
  });

  it('cancels a run, keeps the draft and ends with Better stopped', async () => {
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: false } };
      if (params.op === 'cancel') {
        expect(params.input).toEqual({ runId: 'run-1', token: 'token-1' });
        return { cancelled: true };
      }
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('keep me');
    fireEvent.click(betterButton());

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Better stopped')).toBeInTheDocument();
    expect(textarea().value).toBe('keep me');
    expect(rpcOps()).toContain('cancel');
  });

  it('forwards a Cancel pressed before the start receipt has arrived', async () => {
    const started = deferred<unknown>();
    let cancelInput: unknown;
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return started.promise;
      if (params.op === 'cancel') { cancelInput = params.input; return { cancelled: true }; }
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('stop early');
    fireEvent.click(betterButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(rpcOps()).not.toContain('cancel');

    await act(async () => { started.resolve({ runId: 'run-9', token: 'token-9', startedAt: 1 }); });

    expect(await screen.findByText('Better stopped')).toBeInTheDocument();
    expect(cancelInput).toEqual({ runId: 'run-9', token: 'token-9' });
    expect(textarea().value).toBe('stop early');
  });

  it('ignores a result that arrives after Cancel has won', async () => {
    const activeAnswer = deferred<unknown>();
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return activeAnswer.promise;
      if (params.op === 'cancel') return { cancelled: true };
      if (params.op === 'take') return { improved: 'a late rewrite' };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('keep this draft');
    fireEvent.click(betterButton());
    await waitFor(() => expect(rpcOps()).toContain('active'));

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Better stopped')).toBeInTheDocument();
    await act(async () => {
      activeAnswer.resolve({ runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: true } });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(screen.getByText('Better stopped')).toBeInTheDocument();
    expect(textarea().value).toBe('keep this draft');
    expect(rpcOps()).not.toContain('take');
  });

  it('keeps a Cancel pressed while offline and sends it on reconnect', async () => {
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: false } };
      if (params.op === 'cancel') return { cancelled: true };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    const { rerender } = render(<InputBar onSend={vi.fn()} isGenerating={false} />);
    type('keep me');
    fireEvent.click(betterButton());
    await screen.findByText('Improving your prompt');

    gatewayMock.connectionState = 'disconnected';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(rpcOps()).not.toContain('cancel');
    expect(screen.getByText('Stopping Better…')).toBeInTheDocument();

    gatewayMock.connectionState = 'connected';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    expect(await screen.findByText('Better stopped')).toBeInTheDocument();
    expect(rpcOps()).toContain('cancel');
    expect(textarea().value).toBe('keep me');
  });

  it('keeps a result taken while Cancel was pending when Cancel comes back false', async () => {
    const taken = deferred<unknown>();
    const cancelled = deferred<unknown>();
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: true } };
      if (params.op === 'take') return taken.promise;
      if (params.op === 'cancel') return cancelled.promise;
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('my draft');
    fireEvent.click(betterButton());
    await waitFor(() => expect(rpcOps()).toContain('take'));

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Stopping Better…')).toBeInTheDocument();
    await act(async () => { taken.resolve({ improved: 'the late rewrite' }); });
    expect(textarea().value).toBe('my draft');

    await act(async () => { cancelled.resolve({ cancelled: false }); });
    expect(await screen.findByRole('button', { name: 'Use this' })).toBeInTheDocument();
    expect(textarea().value).toBe('my draft');
    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(textarea().value).toBe('the late rewrite');
  });

  it('leaves a changed draft alone and applies the rewrite only through Use this', async () => {
    let phase: 'running' | 'done' = 'running';
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: phase === 'done' } };
      if (params.op === 'take') return { improved: 'the rewrite' };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('original prompt');
    fireEvent.click(betterButton());

    type('I kept editing');
    phase = 'done';
    expect(await screen.findByRole('button', { name: 'Use this' })).toBeInTheDocument();
    expect(textarea().value).toBe('I kept editing');

    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(textarea().value).toBe('the rewrite');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(textarea().value).toBe('I kept editing');
  });

  it('writes nothing when the run finishes while another chat is open, then offers Use this on return', async () => {
    let phase: 'running' | 'done' = 'running';
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: phase === 'done' } };
      if (params.op === 'take') return { improved: 'the rewrite' };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    const { rerender } = render(<InputBar onSend={vi.fn()} isGenerating={false} />);
    type('original prompt');
    fireEvent.click(betterButton());
    await screen.findByText('Improving your prompt');

    sessionMock.currentSession = 'agent:main:chat-b';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    type('draft for chat b');
    phase = 'done';
    await waitFor(() => expect(rpcOps()).toContain('take'));
    expect(textarea().value).toBe('draft for chat b');
    expect(card()).toBeNull();

    sessionMock.currentSession = 'agent:main:chat-a';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    expect(await screen.findByRole('button', { name: 'Use this' })).toBeInTheDocument();
    expect(textarea().value).toBe('original prompt');

    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(textarea().value).toBe('the rewrite');
    sessionMock.currentSession = 'agent:main:chat-b';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    expect(textarea().value).toBe('draft for chat b');
  });

  it('reattaches to a run after a reload', async () => {
    localStorage.setItem(STORAGE_KEY_A, JSON.stringify({ runId: 'run-7', token: 'token-7', original: 'my prompt', startedAt: 1 }));
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'active') {
        expect(params.sessionKey).toBe('agent:main:chat-a');
        expect(params.input).toEqual({ runId: 'run-7', token: 'token-7' });
        return { runId: 'run-7', progress: { tools: [{ label: 'read notes.md', state: 'ok' }], toolCount: 1, failedCount: 0, done: false } };
      }
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();

    expect(await screen.findByText('Improving your prompt')).toBeInTheDocument();
    await waitFor(() => expect(card()).toHaveTextContent('1 tool'));
    expect(card()).toHaveTextContent('read notes.md');
  });

  it('takes a finished run it did not watch and offers Use this without inserting it', async () => {
    localStorage.setItem(STORAGE_KEY_A, JSON.stringify({ runId: 'run-8', token: 'token-8', original: 'old draft' }));
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'active') return { runId: 'run-8', progress: { tools: [], toolCount: 0, failedCount: 0, done: true } };
      if (params.op === 'take') return { improved: 'recovered rewrite', readOnly: true };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();

    expect(await screen.findByRole('button', { name: 'Use this' })).toBeInTheDocument();
    expect(textarea().value).toBe('');
    expect(screen.getByText('Better rewrote your prompt read-only: this chat did not let it run commands')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(textarea().value).toBe('recovered rewrite');
  });

  it('shows a stored rewrite without asking the Gateway for it again', async () => {
    localStorage.setItem(STORAGE_KEY_A, JSON.stringify({
      runId: 'run-9',
      token: 'token-9',
      original: 'old draft',
      improved: 'stored rewrite',
    }));
    bar();

    expect(await screen.findByRole('button', { name: 'Use this' })).toBeInTheDocument();
    expect(gatewayMock.rpc).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(textarea().value).toBe('stored rewrite');
  });

  it('offers a stored rewrite after a reload even when the old page had applied it', async () => {
    localStorage.setItem(STORAGE_KEY_A, JSON.stringify({
      runId: 'run-9',
      token: 'token-9',
      original: 'old draft',
      improved: 'applied rewrite',
      appliedAt: 12345,
    }));
    bar();

    expect(await screen.findByRole('button', { name: 'Use this' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(textarea().value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(textarea().value).toBe('applied rewrite');
  });

  it('keeps a rewrite another tab saved when this tab finds the run gone', async () => {
    const activeAnswer = deferred<unknown>();
    localStorage.setItem(STORAGE_KEY_A, JSON.stringify({ runId: 'run-1', token: 'token-1', original: 'old draft' }));
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'active') return activeAnswer.promise;
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    await waitFor(() => expect(rpcOps()).toContain('active'));

    // The other tab took the result while this tab's active reply was in flight.
    localStorage.setItem(STORAGE_KEY_A, JSON.stringify({
      runId: 'run-1',
      token: 'token-1',
      original: 'old draft',
      improved: 'saved by the other tab',
    }));
    await act(async () => { activeAnswer.resolve({}); });

    expect(await screen.findByRole('button', { name: 'Use this' })).toBeInTheDocument();
    expect(localStorage.getItem(STORAGE_KEY_A)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(textarea().value).toBe('saved by the other tab');
  });

  it('waits for Use this while voice records, and never writes the read-only composer', async () => {
    let done = false;
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done } };
      if (params.op === 'take') return { improved: 'the rewrite' };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    const { rerender } = render(<InputBar onSend={vi.fn()} isGenerating={false} />);
    type('my draft');
    fireEvent.click(betterButton());
    await screen.findByText('Improving your prompt');

    voiceMock.voiceState = 'recording';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    done = true;
    expect(await screen.findByRole('button', { name: 'Use this' })).toBeInTheDocument();
    expect(textarea().value).toBe('my draft');
    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(textarea().value).toBe('my draft');

    voiceMock.voiceState = 'idle';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(textarea().value).toBe('the rewrite');
  });

  it('drops every run and card on sign-out', async () => {
    localStorage.setItem(STORAGE_KEY_A, JSON.stringify({
      runId: 'run-9',
      token: 'token-9',
      original: 'old draft',
      improved: 'stored rewrite',
    }));
    bar();
    expect(await screen.findByRole('button', { name: 'Use this' })).toBeInTheDocument();

    await act(async () => { clearBetterClientState(); });
    expect(card()).toBeNull();
  });

  it('clears a receipt the Gateway no longer knows and says to run Better again', async () => {
    localStorage.setItem(STORAGE_KEY_A, JSON.stringify({ runId: 'gone', token: 'gone-token', original: 'x' }));
    gatewayMock.rpc.mockResolvedValue({});
    bar();

    expect(await screen.findByText('Better could not finish')).toBeInTheDocument();
    expect(card()).toHaveTextContent('This Better run is unavailable; run Better again.');
    expect(localStorage.getItem(STORAGE_KEY_A)).toBeNull();
  });

  it('refuses a slash command with a card message and starts nothing', async () => {
    bar();
    type('/compact');
    fireEvent.click(betterButton());

    expect(await screen.findByText('Better could not finish')).toBeInTheDocument();
    expect(card()).toHaveTextContent('Better leaves slash commands alone. Write the request without the leading slash.');
    expect(gatewayMock.rpc).not.toHaveBeenCalled();
  });

  it('pauses polling while the socket is down and resumes when it returns', async () => {
    let active = 0;
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') { active += 1; return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: false } }; }
      throw new Error(`unexpected ${String(params.op)}`);
    });
    const { rerender } = render(<InputBar onSend={vi.fn()} isGenerating={false} />);
    type('draft');
    fireEvent.click(betterButton());
    await waitFor(() => expect(active).toBeGreaterThan(0));

    gatewayMock.connectionState = 'disconnected';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    const pausedAt = active;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(active).toBe(pausedAt);

    gatewayMock.connectionState = 'connected';
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    await waitFor(() => expect(active).toBeGreaterThan(pausedAt));
  });

  it('stops Better traffic when a reconnect no longer advertises the method, and resumes when it does', async () => {
    let active = 0;
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') { active += 1; return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: false } }; }
      throw new Error(`unexpected ${String(params.op)}`);
    });
    const { rerender } = render(<InputBar onSend={vi.fn()} isGenerating={false} />);
    type('draft');
    fireEvent.click(betterButton());
    await waitFor(() => expect(active).toBeGreaterThan(0));

    gatewayMock.methods = null;
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    const pausedAt = active;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(active).toBe(pausedAt);
    expect(screen.queryByLabelText('Better: deepen this draft')).toBeNull();

    gatewayMock.methods = new Set([BETTER_METHOD]);
    rerender(<InputBar onSend={vi.fn()} isGenerating={false} />);
    await waitFor(() => expect(active).toBeGreaterThan(pausedAt));
  });

  it('keeps polling through a dropped-socket rejection', async () => {
    let active = 0;
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') {
        active += 1;
        if (active === 1) throw new Error('WebSocket disconnected');
        return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: true } };
      }
      if (params.op === 'take') return { improved: 'after the drop' };
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('draft');
    fireEvent.click(betterButton());

    await waitFor(() => expect(textarea().value).toBe('after the drop'));
  });

  it('retries a take whose answer was lost to a dropped socket', async () => {
    let takes = 0;
    gatewayMock.rpc.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params.op === 'start') return { runId: 'run-1', token: 'token-1', startedAt: 1 };
      if (params.op === 'active') return { runId: 'run-1', progress: { tools: [], toolCount: 0, failedCount: 0, done: true } };
      if (params.op === 'take') {
        takes += 1;
        if (takes === 1) throw new Error('WebSocket disconnected');
        return { improved: 'found on the second take' };
      }
      throw new Error(`unexpected ${String(params.op)}`);
    });
    bar();
    type('draft');
    fireEvent.click(betterButton());

    await waitFor(() => expect(textarea().value).toBe('found on the second take'));
    expect(takes).toBe(2);
  });

  it('dismisses a finished card and clears its receipt', async () => {
    localStorage.setItem(STORAGE_KEY_A, JSON.stringify({ runId: 'run-9', token: 'token-9', original: 'x', improved: 'rewrite' }));
    bar();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(card()).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY_A)).toBeNull();
  });

  it('waits a second in the open tab and five when hidden', () => {
    setBetterPollDelayForTests(null);
    expect(betterPollDelay(true)).toBe(1000);
    expect(betterPollDelay(false)).toBe(5000);
  });
});
