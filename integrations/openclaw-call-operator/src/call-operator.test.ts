/** Tests for the call_operator request/response logic against a mocked Nerve. */
import { describe, expect, it, vi } from 'vitest';
import {
  CALL_OPERATOR_DESCRIPTION,
  formatOutcomeText,
  isSubagentSessionKey,
  placeOperatorCall,
  resolveCallerSessionKey,
  resolvePluginConfig,
} from './call-operator';

const CONFIG = { nerveUrl: 'http://127.0.0.1:3196/', token: 'calls-token' };
const CONTEXT = { agentId: 'linus', sessionKey: 'agent:linus:main' };

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A scripted Nerve: `create` answers POST /api/calls, `polls` answer each GET in order. */
function mockNerve(script: {
  create: Response | (() => Response);
  polls?: Array<Response | Error | ((signal?: AbortSignal) => Promise<Response>)>;
  /** What the hang-up answers; defaults to a successful cancel. */
  cancel?: Response;
}) {
  const calls: Recorded[] = [];
  const polls = [...(script.polls ?? [])];
  const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({
      url,
      method,
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
      body: typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined,
    });
    if (method === 'POST' && url.endsWith('/api/calls')) {
      return typeof script.create === 'function' ? script.create() : script.create;
    }
    if (method === 'POST' && url.endsWith('/cancel')) {
      return script.cancel ?? json(200, { request: { id: 'call_test1234', state: 'cancelled' } });
    }
    const next = polls.shift();
    if (!next) return json(200, { request: { id: 'call_test1234', state: 'ringing' } });
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(init.signal ?? undefined);
    return next;
  });
  return { fetch: fetchMock as unknown as typeof fetch, calls };
}

const RINGING = (ringUntil = Date.now() + 45_000, createdAt = ringUntil - 45_000) => json(201, {
  request: { id: 'call_test1234', state: 'ringing', createdAt, ringUntil },
});

describe('placeOperatorCall', () => {
  it('rings with the trusted session key and waits for the answer', async () => {
    const nerve = mockNerve({
      create: RINGING(),
      polls: [
        json(200, { request: { id: 'call_test1234', state: 'ringing' } }),
        json(200, { request: { id: 'call_test1234', state: 'answered' } }),
      ],
    });
    const onRinging = vi.fn();

    const result = await placeOperatorCall(
      { reason: '  The deploy needs a go/no-go.  ', urgency: 'critical' },
      CONTEXT,
      CONFIG,
      { fetch: nerve.fetch, onRinging, retryDelayMs: 1 },
    );

    expect(result).toEqual({
      ok: true,
      outcome: 'answered',
      callId: 'call_test1234',
      message: expect.stringMatching(/live voice call/),
    });
    expect(result).not.toHaveProperty('status');
    expect(onRinging).toHaveBeenCalledWith('call_test1234');

    const [create, ...polls] = nerve.calls;
    expect(create).toMatchObject({
      url: 'http://127.0.0.1:3196/api/calls',
      method: 'POST',
      headers: { Authorization: 'Bearer calls-token' },
      body: { sessionKey: 'agent:linus:main', agentId: 'linus', reason: 'The deploy needs a go/no-go.', urgency: 'critical' },
    });
    expect(polls[0].url).toMatch(/\/api\/calls\/call_test1234\?waitMs=\d+$/);
    expect(polls[0].headers.Authorization).toBe('Bearer calls-token');
    expect(formatOutcomeText(result)).toMatch(/^Call outcome: answered\. /);
  });

  it.each([
    ['declined'],
    ['missed'],
    ['cancelled'],
    ['expired'],
  ])('reports a %s call', async (state) => {
    const nerve = mockNerve({ create: RINGING(), polls: [json(200, { request: { id: 'call_test1234', state } })] });
    const result = await placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, { fetch: nerve.fetch });
    expect(result).toMatchObject({ ok: true, outcome: state, callId: 'call_test1234' });
    expect(result.message).toMatch(/message/);
  });

  it.each([
    [409, { code: 'busy', error: 'busy' }, 'busy'],
    [409, { code: 'quiet_hours', error: 'quiet' }, 'quiet_hours'],
    [429, { code: 'rate_limited', retryAfterSeconds: 120 }, 'rate_limited'],
  ])('returns not_placed for a %i %s refusal', async (status, body, code) => {
    const nerve = mockNerve({ create: json(status, body) });
    const result = await placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, { fetch: nerve.fetch });
    expect(result).toMatchObject({ ok: true, outcome: 'not_placed', code });
    if (code === 'rate_limited') expect(result.retryAfterSeconds).toBe(120);
    expect(nerve.calls).toHaveLength(1);
  });

  it('throws for auth, config and server failures', async () => {
    await expect(placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, {
      fetch: mockNerve({ create: json(401, { error: 'Invalid calls token' }) }).fetch,
    })).rejects.toThrow(/rejected the calls token/);
    await expect(placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, {
      fetch: mockNerve({ create: json(500, { error: 'disk full' }) }).fetch,
    })).rejects.toThrow(/500.*disk full/);
    await expect(placeOperatorCall({ reason: 'Hi' }, CONTEXT, { ...CONFIG, token: '' }))
      .rejects.toThrow(/not configured/);
    await expect(placeOperatorCall({ reason: '   ' }, CONTEXT, CONFIG))
      .rejects.toThrow(/needs a reason/);
    await expect(placeOperatorCall({ reason: 'Hi' }, {}, CONFIG))
      .rejects.toThrow(/agent session/);
  });

  it('hangs up the ringing request when the tool call is aborted', async () => {
    const controller = new AbortController();
    const nerve = mockNerve({
      create: RINGING(),
      polls: [
        (signal) => new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          setTimeout(() => controller.abort(new Error('run cancelled')), 5);
        }),
      ],
    });

    await expect(placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, { fetch: nerve.fetch, signal: controller.signal }))
      .rejects.toThrow('run cancelled');
    const cancel = nerve.calls.find((call) => call.url.endsWith('/cancel'));
    expect(cancel).toMatchObject({ method: 'POST', url: 'http://127.0.0.1:3196/api/calls/call_test1234/cancel' });
  });

  it('retries a dropped poll and hangs up once the local budget is spent', async () => {
    const nerve = mockNerve({
      create: RINGING(),
      polls: [new Error('ECONNREFUSED'), json(503, {})],
    });
    const result = await placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, {
      fetch: nerve.fetch,
      retryDelayMs: 1,
      pollWaitMs: 1,
      maxWaitMs: 30,
    });
    expect(result.outcome).toBe('missed');
    expect(nerve.calls.some((call) => call.url.endsWith('/cancel'))).toBe(true);
  });

  it.each([401, 403])('reports a rejected token (%i) while polling instead of retrying and calling it missed', async (status) => {
    const nerve = mockNerve({
      create: RINGING(),
      polls: [json(status, { error: 'Invalid calls token' }), json(200, { request: { id: 'call_test1234', state: 'answered' } })],
    });
    await expect(placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, {
      fetch: nerve.fetch,
      retryDelayMs: 1,
      pollWaitMs: 1,
    })).rejects.toThrow(/rejected the calls token/);
    // One poll, no retry.
    expect(nerve.calls.filter((call) => call.method === 'GET')).toHaveLength(1);
  });

  it.each(['answered', 'declined', 'missed'] as const)(
    'reports %s when Nerve says the call ended that way as it was being hung up',
    async (state) => {
      const nerve = mockNerve({
        create: RINGING(),
        polls: [new Error('ECONNREFUSED')],
        cancel: json(409, { code: 'not_ringing', request: { id: 'call_test1234', state } }),
      });
      const result = await placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, {
        fetch: nerve.fetch,
        retryDelayMs: 1,
        pollWaitMs: 1,
        maxWaitMs: 20,
      });
      expect(result.outcome).toBe(state);
      expect(nerve.calls.some((call) => call.url.endsWith('/cancel'))).toBe(true);
    },
  );

  it('reports missed when the hang-up gives no usable answer', async () => {
    const nerve = mockNerve({
      create: RINGING(),
      polls: [new Error('ECONNREFUSED')],
      cancel: json(409, { code: 'not_ringing' }),
    });
    const result = await placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, {
      fetch: nerve.fetch,
      retryDelayMs: 1,
      pollWaitMs: 1,
      maxWaitMs: 20,
    });
    expect(result.outcome).toBe('missed');
  });

  it('keeps polling when Nerve\'s clock is far behind the Gateway\'s', async () => {
    // Nerve stamped this call ten minutes ago by the Gateway's clock.
    const createdAt = Date.now() - 10 * 60_000;
    const nerve = mockNerve({
      create: RINGING(createdAt + 45_000, createdAt),
      polls: [
        json(200, { request: { id: 'call_test1234', state: 'ringing' } }),
        json(200, { request: { id: 'call_test1234', state: 'answered' } }),
      ],
    });
    const result = await placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, {
      fetch: nerve.fetch,
      retryDelayMs: 1,
      pollWaitMs: 1,
    });
    expect(result.outcome).toBe('answered');
    expect(nerve.calls.some((call) => call.url.endsWith('/cancel'))).toBe(false);
  });

  it('abandons a poll that never answers once the budget is spent', async () => {
    const nerve = mockNerve({
      create: RINGING(),
      polls: [(signal) => new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      })],
    });
    const result = await placeOperatorCall({ reason: 'Hi' }, CONTEXT, CONFIG, {
      fetch: nerve.fetch,
      retryDelayMs: 1,
      pollWaitMs: 1,
      maxWaitMs: 20,
    });
    expect(result.outcome).toBe('missed');
    expect(nerve.calls.some((call) => call.url.endsWith('/cancel'))).toBe(true);
  }, 10_000);
});

describe('call_operator context and config', () => {
  it('opens the call in the calling agent session', () => {
    expect(resolveCallerSessionKey({ sessionKey: 'agent:linus:telegram:123', agentId: 'other' }))
      .toEqual({ agentId: 'linus', sessionKey: 'agent:linus:telegram:123' });
    expect(resolveCallerSessionKey({ agentId: 'linus', sessionKey: 'main' }))
      .toEqual({ agentId: 'linus', sessionKey: 'agent:linus:main' });
    expect(resolveCallerSessionKey({ agentId: 'linus' }))
      .toEqual({ agentId: 'linus', sessionKey: 'agent:linus:main' });
    expect(() => resolveCallerSessionKey({ sessionKey: 'main' })).toThrow();
  });

  it('keeps subagents off the phone', () => {
    expect(isSubagentSessionKey('agent:linus:subagent:abc')).toBe(true);
    expect(isSubagentSessionKey('agent:linus:main')).toBe(false);
    expect(isSubagentSessionKey(undefined)).toBe(false);
  });

  it('reads config before the environment', () => {
    expect(resolvePluginConfig({ nerveUrl: 'http://nerve:4000/', token: ' a ' }, { NERVE_CALLS_TOKEN: 'b' }))
      .toEqual({ nerveUrl: 'http://nerve:4000', token: 'a' });
    expect(resolvePluginConfig({}, { NERVE_CALLS_TOKEN: 'b', NERVE_URL: 'http://n:1' }))
      .toEqual({ nerveUrl: 'http://n:1', token: 'b' });
    expect(resolvePluginConfig(undefined, {})).toEqual({ nerveUrl: 'http://127.0.0.1:3080', token: '' });
  });

  it('tells the model to prefer a message', () => {
    expect(CALL_OPERATOR_DESCRIPTION).toMatch(/Only call when talking is genuinely better than a message/);
  });
});
