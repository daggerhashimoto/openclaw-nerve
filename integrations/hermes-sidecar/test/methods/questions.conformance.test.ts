// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3999/"}
/**
 * Conformance: Nerve's own question code against the sidecar and a fake Hermes with clarify on.
 *
 * The browser side is Nerve's real `useWebSocket` hook through Nerve's real `/ws` proxy
 * (server/lib/ws-proxy.ts), as in test/conformance/nerve-client.conformance.test.ts, with Nerve's
 * real `useQuestions` store (src/features/questions/useQuestions.ts) on top: it lists on connect,
 * takes `question.requested` and `question.resolved`, and answers with `question.resolve` built by
 * Nerve's question model. Each kind of answer is given the way the dock gives it (pick, toggle,
 * type, skip, a message typed into the composer), and what reaches the fake Hermes is checked.
 * Every question frame of the session is then validated against the published schema.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react/pure';
import WsClient from 'ws';

vi.mock('../../../../server/lib/config.js', () => ({
  config: {
    auth: false,
    host: '127.0.0.1',
    port: 3999,
    sslPort: 3998,
    sessionSecret: 'conformance-secret',
    gatewayToken: '',
    gatewayUrl: 'http://127.0.0.1:1',
  },
  WS_ALLOWED_HOSTS: new Set(['localhost', '127.0.0.1', '::1']),
  SESSION_COOKIE_NAME: 'nerve_session_3999',
}));

import { config as nerveConfig } from '../../../../server/lib/config.js';
import { closeAllWebSockets, setupWebSocketProxy } from '../../../../server/lib/ws-proxy.js';
import { useWebSocket } from '@/hooks/useWebSocket';
import { useQuestions } from '@/features/questions/useQuestions';
import { answerLabel, pendingForSession, resolvedForSession, type QuestionPrompt } from '@/features/questions/questionModel';
import type { GatewayEvent } from '@/types';
import { silentLogger } from '../../src/log.js';
import { QUESTION_ID } from '../../src/methods/clarifyPrompts.js';
import { startSidecar, type RunningSidecar } from '../../src/server.js';
import { startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import { capturedClarify, clarifyStep, enableClarify, multiSelectClarify } from '../fake-hermes/clarify.js';
import type { FakeRun, Step } from '../fake-hermes/store.js';
import { FAST_TIMING, makeTempDir, removeDir, TEST_TOKEN, testConfig } from '../helpers/harness.js';
import { expectValidPayload, readFrameLog } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';

let fake: FakeHermes;
let sidecar: RunningSidecar;
let proxy: http.Server;
let proxyPort = 0;
let frameLog = '';
const created: string[] = [];

class NodeWebSocket extends WsClient {
  constructor(url: string) {
    const target = new URL(url);
    target.host = `127.0.0.1:${proxyPort}`;
    super(target.toString(), { origin: 'http://127.0.0.1:3999' });
  }
}

// The app's GatewayContext fans the hook's one event callback out to subscribers; so does this
const handlers = new Set<(msg: GatewayEvent) => void>();
const subscribe = (handler: (msg: GatewayEvent) => void) => {
  handlers.add(handler);
  return () => { handlers.delete(handler); };
};

const hook = renderHook(() => {
  const ws = useWebSocket();
  const questions = useQuestions({ rpc: ws.rpc, subscribe, connectionState: ws.connectionState, currentSessionKey: MAIN });
  return { ws, questions };
});
hook.result.current.ws.onEvent.current = (msg) => {
  for (const handler of handlers) handler(msg);
};
const rpc = (method: string, params: Record<string, unknown> = {}) => hook.result.current.ws.rpc(method, params);
const questions = () => hook.result.current.questions;

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = NodeWebSocket;
  const dataDir = await makeTempDir('nerve-data');
  const stateDir = await makeTempDir('questions-state');
  created.push(dataDir, stateDir);
  frameLog = path.join(dataDir, 'frames.jsonl');
  process.env.NERVE_DATA_DIR = dataDir;

  fake = await startFakeHermes();
  fake.store.stepGapMs = 2;
  enableClarify(fake);
  sidecar = await startSidecar({
    config: testConfig(fake, stateDir, { HERMES_SIDECAR_FRAME_LOG: frameLog }),
    log: silentLogger,
    timing: FAST_TIMING,
  });

  const mutable = nerveConfig as { gatewayUrl: string; gatewayToken: string };
  mutable.gatewayUrl = `http://127.0.0.1:${sidecar.port}`;
  mutable.gatewayToken = TEST_TOKEN;
  proxy = http.createServer();
  setupWebSocketProxy(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterAll(async () => {
  act(() => hook.result.current.ws.disconnect());
  hook.unmount();
  closeAllWebSockets();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await sidecar.close();
  await fake.close();
  for (const dir of created) await removeDir(dir);
  delete process.env.NERVE_DATA_DIR;
  vi.restoreAllMocks();
});

/** Send a message whose run asks the scripted question; resolves with Nerve's prompt for it. */
async function ask(steps: Step[], message: string): Promise<{ prompt: QuestionPrompt; run: () => FakeRun; key: string }> {
  fake.store.scripts.push(steps);
  const key = `conf-q-${message.replace(/\W+/g, '-')}-${Date.now()}`;
  const before = new Set(Object.keys(questions().state.prompts));
  await act(async () => { await rpc('chat.send', { sessionKey: MAIN, message, idempotencyKey: key }); });
  let prompt: QuestionPrompt | undefined;
  await waitFor(() => {
    prompt = pendingForSession(questions().state, MAIN).find((p) => !before.has(p.id));
    expect(prompt).toBeDefined();
  }, { timeout: 5_000, interval: 20 });
  const run = () => [...fake.store.runs.values()].find((r) => r.input === message)!;
  return { prompt: prompt!, run, key };
}

async function settled(id: string): Promise<QuestionPrompt> {
  let ended: QuestionPrompt | undefined;
  await waitFor(() => {
    ended = resolvedForSession(questions().state, MAIN).find((p) => p.id === id);
    expect(ended).toBeDefined();
  }, { timeout: 5_000, interval: 20 });
  return ended!;
}

describe('Nerve\'s question store on the sidecar', () => {
  it('connects, sees question.* advertised, and lists nothing yet', async () => {
    await act(async () => { await hook.result.current.ws.connect(`ws://127.0.0.1:${sidecar.port}`, ''); });
    expect(hook.result.current.ws.connectionState).toBe('connected');
    const methods = hook.result.current.ws.methods;
    expect(methods?.has('question.list') && methods.has('question.resolve')).toBe(true);
    expect(pendingForSession(questions().state, MAIN)).toEqual([]);
  });

  it('shows a captured choice prompt in the open session as asked, with its recommended choice, and a pick reaches Hermes', async () => {
    const { prompt, run } = await ask([clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'Which colour, conformance?');
    expect(prompt).toMatchObject({ sessionKey: MAIN, agentId: 'hermes', status: 'pending' });
    expect(prompt.questions).toEqual([{
      questionId: QUESTION_ID,
      header: '',
      question: 'Which colour do you prefer?',
      options: [
        { label: 'red', value: 'clarify-choice:1', recommended: true },
        { label: 'green', value: 'clarify-choice:2' },
        { label: 'blue', value: 'clarify-choice:3' },
      ],
    }]);
    expect(prompt.expiresAtMs - prompt.createdAtMs).toBe(90_000);
    act(() => questions().toggleOption(prompt.id, QUESTION_ID, 'clarify-choice:1'));
    let ok = false;
    await act(async () => { ok = await questions().submit(prompt.id); });
    expect(ok).toBe(true);
    expect(run().answers.map((a) => a.value)).toEqual(['red']);
    const ended = await settled(prompt.id);
    expect(ended).toMatchObject({ status: 'answered', answers: { [QUESTION_ID]: ['clarify-choice:1'] } });
    // The transcript summary shows the option's label
    expect(answerLabel(ended.questions[0], 'clarify-choice:1')).toBe('red');
    expect(pendingForSession(questions().state, MAIN)).toEqual([]);
  });

  it('toggles several choices of a multi-select question; Hermes gets the JSON array', async () => {
    const { prompt, run } = await ask([clarifyStep(multiSelectClarify()), { complete: 'ok' }], 'Where should the fix go, conformance?');
    expect(prompt.questions[0].multiSelect).toBe(true);
    act(() => questions().toggleOption(prompt.id, QUESTION_ID, 'clarify-choice:1'));
    act(() => questions().toggleOption(prompt.id, QUESTION_ID, 'clarify-choice:3'));
    await act(async () => { await questions().submit(prompt.id); });
    expect(run().answers.map((a) => a.value)).toEqual(['["staging","preview"]']);
    expect((await settled(prompt.id)).answers).toEqual({ [QUESTION_ID]: ['clarify-choice:1', 'clarify-choice:3'] });
  });

  it('types a free-form answer; Hermes gets the text', async () => {
    const { prompt, run } = await ask([clarifyStep(capturedClarify('free')), { complete: 'Capybara.' }], 'Favourite animal, conformance?');
    expect(prompt.questions[0].options).toEqual([]);
    act(() => questions().setFreeText(prompt.id, QUESTION_ID, '  a capybara  '));
    await act(async () => { await questions().submit(prompt.id); });
    expect(run().answers.map((a) => a.value)).toEqual(['a capybara']);
    await settled(prompt.id);
  });

  it('takes a message typed into the composer as the answer: "2" picks the second choice', async () => {
    const { prompt, run } = await ask([clarifyStep(capturedClarify('choice')), { complete: 'green' }], 'Colour by number, conformance?');
    let routed = false;
    act(() => { routed = questions().routeComposerMessage(MAIN, '2'); });
    expect(routed).toBe(true);
    await act(async () => { await questions().submit(prompt.id); });
    expect(run().answers.map((a) => a.value)).toEqual(['green']);
  });

  it('skips; Hermes gets the empty answer, and the transcript summary says skipped', async () => {
    const { prompt, run } = await ask([clarifyStep(capturedClarify('skip')), { complete: 'None' }], 'Skip me, conformance.');
    await act(async () => { await questions().skip(prompt.id); });
    expect(run().answers.map((a) => a.value)).toEqual(['']);
    expect((await settled(prompt.id)).status).toBe('cancelled');
  });

  it('lets a question Hermes gave up on go as expired', async () => {
    const { prompt } = await ask([clarifyStep(capturedClarify('unanswered'), { timeoutMs: 150 }), { delta: 'none' }, { complete: 'none' }], 'Nobody answers, conformance.');
    expect((await settled(prompt.id)).status).toBe('expired');
  });

  it('lets a question go as cancelled when the run is stopped', async () => {
    const { prompt } = await ask([clarifyStep(capturedClarify('choice')), { complete: 'never' }], 'Stop me, conformance.');
    await act(async () => { await rpc('chat.abort', { sessionKey: MAIN }); });
    expect((await settled(prompt.id)).status).toBe('cancelled');
  });

  it('shows a pending question to a tab opened later (question.list), and its answer ends it in the first tab', async () => {
    const { prompt, run } = await ask([clarifyStep(capturedClarify('choice')), { complete: 'blue' }], 'Another tab, conformance.');
    const tabHandlers = new Set<(msg: GatewayEvent) => void>();
    const tabSubscribe = (handler: (msg: GatewayEvent) => void) => {
      tabHandlers.add(handler);
      return () => { tabHandlers.delete(handler); };
    };
    const tab = renderHook(() => {
      const ws = useWebSocket();
      const store = useQuestions({ rpc: ws.rpc, subscribe: tabSubscribe, connectionState: ws.connectionState, currentSessionKey: MAIN });
      return { ws, store };
    });
    tab.result.current.ws.onEvent.current = (msg) => {
      for (const handler of tabHandlers) handler(msg);
    };
    try {
      await act(async () => { await tab.result.current.ws.connect(`ws://127.0.0.1:${sidecar.port}`, ''); });
      await waitFor(() => expect(pendingForSession(tab.result.current.store.state, MAIN).map((p) => p.id)).toEqual([prompt.id]), { timeout: 5_000, interval: 20 });
      expect(pendingForSession(tab.result.current.store.state, MAIN)[0].questions).toEqual(prompt.questions);
      act(() => tab.result.current.store.toggleOption(prompt.id, QUESTION_ID, 'clarify-choice:3'));
      await act(async () => { await tab.result.current.store.submit(prompt.id); });
      expect(run().answers.map((a) => a.value)).toEqual(['blue']);
      expect(await settled(prompt.id)).toMatchObject({ status: 'answered', answers: { [QUESTION_ID]: ['clarify-choice:3'] } });
    } finally {
      act(() => tab.result.current.ws.disconnect());
      tab.unmount();
    }
  });
});

describe('every question frame of this session against @openclaw/gateway-protocol 2026.12.2', () => {
  it('validates params, results and events', async () => {
    await sidecar.close();
    const frames = readFrameLog(frameLog);
    const methodOf = new Map<string, string>();
    const counts: Record<string, number> = {};
    const check = (definition: string, value: unknown) => {
      expectValidPayload('questions', definition, value);
      counts[definition] = (counts[definition] ?? 0) + 1;
    };
    for (const { dir, conn, frame } of frames) {
      if (dir === 'in' && frame.type === 'req') {
        methodOf.set(`${conn}:${String(frame.id)}`, String(frame.method));
        if (frame.method === 'question.list') check('QuestionListParams', frame.params ?? {});
        if (frame.method === 'question.resolve') check('QuestionResolveParams', frame.params);
      } else if (dir === 'out' && frame.type === 'res' && frame.ok === true) {
        const method = methodOf.get(`${conn}:${String(frame.id)}`);
        if (method === 'question.list') check('QuestionListResult', frame.payload);
        if (method === 'question.resolve') check('QuestionResolveResult', frame.payload);
      } else if (dir === 'out' && frame.type === 'event') {
        if (frame.event === 'question.requested') check('QuestionRecord', frame.payload);
        if (frame.event === 'question.resolved') check('QuestionResolvedEvent', frame.payload);
      }
    }
    expect(counts.QuestionRecord).toBeGreaterThanOrEqual(8);
    expect(counts.QuestionResolvedEvent).toBeGreaterThanOrEqual(8);
    expect(counts.QuestionResolveParams).toBeGreaterThanOrEqual(6);
    expect(counts.QuestionListResult).toBeGreaterThanOrEqual(2);
  });
});
