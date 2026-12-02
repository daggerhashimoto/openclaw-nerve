/**
 * How often the app shell renders while agents write. App reads the session context and the chat
 * state; it renders whenever either value changes, and every shell panel under it renders with it.
 * A probe reading the same contexts counts those renders while a reply streams in the open room and
 * while another session streams in the background. Before the streamed fields and the event log
 * left those contexts, the shell rendered once per gateway frame: 201 times for each reply here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useEffect } from 'react';
import { render, act, waitFor, cleanup, screen } from '@testing-library/react';
import type { GatewayEvent } from '@/types';

const OPEN = 'agent:main:main';
const OTHER = 'agent:writer:main';
const TOKENS = 100;
const FRAME_MS = 20;

const handlers: Array<(msg: GatewayEvent) => void> = [];

vi.mock('./GatewayContext', () => {
  const subscribe = (handler: (msg: GatewayEvent) => void) => {
    handlers.push(handler);
    return () => { handlers.splice(handlers.indexOf(handler), 1); };
  };
  const rpc = async (method: string) => {
    if (method === 'sessions.list') return { sessions: [{ sessionKey: OPEN, label: 'Main' }, { sessionKey: OTHER, label: 'Writer' }] };
    if (method === 'chat.history') return { messages: [] };
    return {};
  };
  return { useGateway: () => ({ connectionState: 'connected', rpc, subscribe }) };
});
vi.mock('./SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false, speak: () => {} }),
}));
vi.mock('@/features/voice/audio-feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  playPing: () => {},
  ensureAudioContext: () => {},
}));

function jsonResponse(data: unknown): Response {
  return { ok: true, json: async () => data } as Response;
}

const renders = { shell: 0, stream: 0 };

async function mount() {
  const { SessionProvider, useSessionContext } = await import('./SessionContext');
  const { ChatProvider, useChatState, useChatStream } = await import('./ChatContext');
  // Reads what App reads: each render here is a render of App and every panel it draws.
  function Shell() {
    useSessionContext();
    useChatState();
    useEffect(() => { renders.shell += 1; });
    return null;
  }
  // Reads what the chat panel reads on top: it still follows the stream.
  function ChatStream() {
    const { stream } = useChatStream();
    useEffect(() => { renders.stream += 1; });
    return <div data-testid="streamed">{stream.html}</div>;
  }
  render(
    <SessionProvider>
      <ChatProvider>
        <Shell />
        <ChatStream />
      </ChatProvider>
    </SessionProvider>,
  );
  await waitFor(() => expect(handlers).toHaveLength(2));
  // Let the first session read and history read land.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  vi.useFakeTimers();
}

function deliver(event: string, payload: Record<string, unknown>) {
  for (const handler of [...handlers]) handler({ type: 'event', event, payload } as GatewayEvent);
}

/** One reply as OpenClaw streams it: a lifecycle start, an agent assistant frame and a chat delta per token. */
async function streamReply(sessionKey: string, runId: string) {
  await act(async () => {
    deliver('agent', { sessionKey, runId, stream: 'lifecycle', data: { phase: 'start' } });
    deliver('chat', { sessionKey, runId, state: 'started' });
  });
  let text = '';
  for (let i = 0; i < TOKENS; i += 1) {
    text += ` word${i}`;
    // Each frame is its own socket message, so React renders for each.
    await act(async () => {
      deliver('agent', { sessionKey, runId, stream: 'assistant', data: { text, delta: ` word${i}` } });
    });
    await act(async () => {
      deliver('chat', { sessionKey, runId, state: 'delta', deltaText: ` word${i}` });
      await vi.advanceTimersByTimeAsync(FRAME_MS);
    });
  }
  return text;
}

describe('shell renders while agents write', () => {
  beforeEach(() => {
    handlers.length = 0;
    renders.shell = 0;
    renders.stream = 0;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/agentlog')) return jsonResponse([]);
      if (url.includes('/api/sessions/hidden')) return jsonResponse({ ok: true, sessions: [] });
      return jsonResponse({});
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('renders the shell a few times for a reply in the open room, not once per streamed token', async () => {
    await mount();
    const before = { ...renders };
    await streamReply(OPEN, 'run-open');
    // The run starting, the status pill and the streamed-token reports: six here, against 201 frames.
    expect(renders.shell - before.shell).toBeLessThanOrEqual(10);
    expect(renders.stream - before.stream).toBeGreaterThan(TOKENS / 2);
    expect(screen.getByTestId('streamed').textContent).toContain(`word${TOKENS - 1}`);
  });

  it('leaves the shell alone while another session writes, but for its pill every half second', async () => {
    await mount();
    const before = { ...renders };
    await streamReply(OTHER, 'run-other');
    // 100 tokens 20 ms apart is two seconds: about four streamed-token reports plus the status changes.
    expect(renders.shell - before.shell).toBeLessThanOrEqual(10);
    expect(renders.stream - before.stream).toBe(0);
  });
});
