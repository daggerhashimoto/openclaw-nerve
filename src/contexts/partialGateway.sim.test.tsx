/**
 * Nerve against a simulated gateway that lists only part of OpenClaw's methods: the real Gateway and
 * Chat providers plus the questions and approvals hooks load, render the transcript, run a turn, and
 * never ask for a method the gateway did not list, with nothing logged as an error. The same mount
 * against a gateway that lists everything (or nothing) still asks for each of them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { SimGateway, SIM_SESSION, SIM_START } from '@/test/sim/gatewaySim';
import { publishGatewayMethods } from '@/lib/gatewayMethods';
import type { ChatMsg } from '@/features/chat/types';

const holder = vi.hoisted(() => ({
  gw: null as unknown as import('@/test/sim/gatewaySim').SimGateway,
  methods: null as ReadonlySet<string> | null,
  calls: [] as string[],
  messages: [] as unknown[],
  send: null as null | ((text: string) => Promise<unknown>),
}));

vi.mock('@/hooks/useWebSocket', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    useWebSocket: () => {
      const gw = holder.gw;
      const onEvent = useRef<((msg: unknown) => void) | null>(null);
      useEffect(() => gw.subscribe((msg) => onEvent.current?.(msg)), [gw]);
      return {
        connectionState: gw.connectionState,
        connect: async () => {},
        disconnect: () => {},
        retryNow: () => {},
        rpc: (method: string, params?: Record<string, unknown>) => {
          holder.calls.push(method);
          return gw.rpc(method, params);
        },
        onEvent,
        connectError: '',
        reconnectAttempt: 0,
        attachmentPolicy: null,
        methods: holder.methods,
      };
    },
  };
});
vi.mock('./SessionContext', () => ({
  useSessionContext: () => ({ currentSession: SIM_SESSION, sessions: [] }),
}));
vi.mock('./SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false, speak: () => {} }),
}));
vi.mock('@/features/voice/audio-feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  playPing: () => {},
}));

/** Methods a chat-only gateway would list: no status, live subscription, questions or approvals. */
const CHAT_ONLY = ['chat.send', 'chat.history', 'chat.abort', 'chat.message.get', 'sessions.list'];
/** What the mounted features ask for when nothing stops them. */
const GATED = ['status', 'sessions.messages.subscribe', 'question.list', 'exec.approval.list'];

async function mountNerve() {
  const { GatewayProvider, useGateway } = await import('./GatewayContext');
  const { ChatProvider, useChat } = await import('./ChatContext');
  const { useQuestions } = await import('@/features/questions/useQuestions');
  const { useExecApprovals } = await import('@/features/attention/execApprovals');
  function Probe() {
    const chat = useChat();
    const gateway = useGateway();
    useQuestions({ rpc: gateway.rpc, subscribe: gateway.subscribe, connectionState: gateway.connectionState, currentSessionKey: SIM_SESSION });
    useExecApprovals({ active: true, connected: true });
    useEffect(() => {
      holder.messages = chat.messages;
      holder.send = chat.handleSend;
    }, [chat]);
    return null;
  }
  return render(<GatewayProvider><ChatProvider><Probe /></ChatProvider></GatewayProvider>);
}

/** Let the gateway answer everything outstanding and every timer run out. */
async function settle(gw: SimGateway) {
  for (let quietMs = 0, guard = 0; quietMs < 12_000 && guard < 3_000; guard++) {
    if (gw.canDeliver) {
      await act(async () => gw.deliverNext());
      quietMs = 0;
    } else if (gw.canAnswer) {
      gw.answerOne();
    } else if (gw.canHandle) {
      gw.handleOne();
    } else if (gw.runActive) {
      gw.stepRun();
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      quietMs += 1_000;
    }
  }
}

function texts(role: 'user' | 'assistant'): string[] {
  return (holder.messages as ChatMsg[]).filter((m) => m.role === role && !m.streaming).map((m) => m.rawText);
}

describe('Nerve on a partial gateway (simulated)', () => {
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    vi.setSystemTime(SIM_START);
    holder.calls = [];
    errors = vi.spyOn(console, 'error');
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    act(() => publishGatewayMethods(null));
    errors.mockRestore();
  });

  async function playTurn(methods: ReadonlySet<string> | null) {
    const gw = new SimGateway(7, [
      { role: 'user', text: 'Earlier question' },
      { role: 'assistant', text: 'Earlier answer' },
    ]);
    gw.advertised = methods;
    holder.gw = gw;
    holder.methods = methods;
    act(() => publishGatewayMethods(methods));

    await mountNerve();
    await settle(gw);
    expect(texts('assistant')).toContain('Earlier answer');

    let sent!: Promise<unknown>;
    await act(async () => { sent = holder.send!('Hello from a partial gateway'); });
    await settle(gw);
    await act(async () => { await sent; });
    return gw;
  }

  it('loads, renders the chat and runs a turn without asking for an unlisted method or logging an error', async () => {
    const gw = await playTurn(new Set(CHAT_ONLY));

    expect(texts('user')).toContain('Hello from a partial gateway');
    expect(gw.acceptedSends.size).toBe(1);
    expect(texts('assistant').length).toBeGreaterThan(1);
    expect(gw.unlistedCalls).toEqual([]);
    expect(holder.calls.filter((m) => !CHAT_ONLY.includes(m))).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  }, 60_000);

  it.each([
    ['lists every method', new Set([...CHAT_ONLY, ...GATED])],
    ['sends no method list', null],
  ])('still asks for status, the live subscription, questions and approvals when the gateway %s', async (_label, methods) => {
    const gw = await playTurn(methods);

    for (const method of GATED) expect(holder.calls).toContain(method);
    expect(gw.unlistedCalls).toEqual([]);
    expect(texts('user')).toContain('Hello from a partial gateway');
  }, 60_000);
});
