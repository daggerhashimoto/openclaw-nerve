/**
 * HS-09: the sidecar under abuse, from both sides. It must stay up, answer each request it can
 * name with the right error, keep the connections that did nothing wrong, and leak nothing.
 *
 * - From a client: seeded garbage (not JSON, cut short, wrong types, forged cursors, every chat
 *   method with nonsense params), a deeply nested frame, a flood of requests, connections that go
 *   in every way, a client that stops reading, one that vanishes in the middle of a run or of a
 *   request.
 *
 * The limits themselves (frame size, connection cap, request rate, lockouts) belong to the
 * hardening and are tested there (test/gateway/hardening.test.ts, HS-10); a binary frame's close is
 * the protocol core's (test/gateway/protocol.test.ts). The tests here hold whichever limits apply.
 * - From Hermes (hs09-hermes-proxy.ts in front of the fake): garbage, a wrong shape, unexpected
 *   statuses, a redirect, a body cut short, one that never comes, one too large; an event stream
 *   that repeats, garbles, reorders or drops its frames.
 *
 * The fuzz runs seeds 1-3; `SIDECAR_FUZZ_SEED=<n>` replays one, `SIDECAR_FUZZ_SEEDS=<n>` soaks n.
 * A failure names its seed and the frame that went unanswered.
 */
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeCursor } from '../../src/mapping/paging.js';
import { GatewayClient, makeTempDir, removeDir, sleep, startHarness, type Frame, type Harness, type HarnessOptions } from '../helpers/harness.js';
import { Rng, seeds, startProxy, type HermesProxy } from './hs09-hermes-proxy.js';

const MAIN = 'agent:hermes:main';
const SEEDED = 'agent:hermes:direct:abuse_seed';
const KNOWN_CODES = new Set(['INVALID_REQUEST', 'UNAVAILABLE', 'NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED']);

let h: Harness | null = null;
let proxy: HermesProxy | null = null;
const dirs: string[] = [];

afterEach(async () => {
  await h?.close();
  h = null;
  await proxy?.close();
  proxy = null;
  for (const dir of dirs.splice(0)) await removeDir(dir);
});

function seed(fake: Harness['fake']): void {
  const session = fake.store.createSession({ id: 'abuse_seed', title: 'Seeded' });
  for (let i = 0; i < 12; i++) fake.store.seedTurn(session.id, `question ${i} ${'ü'.repeat(i * 7)}`, `answer ${i} ${'🚀'.repeat(i * 5)}`);
}

/** A harness whose Hermes is reached through a misbehaving proxy. */
async function startBehindProxy(options: HarnessOptions = {}): Promise<{ h: Harness; proxy: HermesProxy }> {
  const p = await startProxy('http://127.0.0.1:1');
  proxy = p;
  h = await startHarness({
    ...options,
    env: { HERMES_URL: p.url, ...options.env },
    seed: async (fake) => {
      p.target = fake.url;
      seed(fake);
      await options.seed?.(fake);
    },
  });
  return { h, proxy: p };
}

async function until(test: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

const responses = (c: GatewayClient, id: string): Frame[] => c.frames.filter((f) => f.type === 'res' && f.id === id);

/** Send a request and wait for its answer frame, whatever it says. */
async function ask(c: GatewayClient, method: string, params: Record<string, unknown>, timeoutMs = 5_000): Promise<Frame> {
  const id = `ask-${Math.random().toString(36).slice(2)}`;
  c.send({ type: 'req', id, method, params });
  await c.waitFor(() => responses(c, id).length > 0, timeoutMs, `answer to ${method}`);
  return responses(c, id)[0];
}

// ─── Seeded garbage from a client ─────────────────────────────────────────────

interface Planted {
  raw: string;
  /** The id an answer must come back with; null when the frame cannot be answered. */
  answerId: string | null;
  label: string;
}

const NASTY_STRINGS = ['', ' ', '\u0000', '../../etc/passwd', 'agent:other:main', 'agent:hermes:', 'agent:hermes:direct:', 'agent:hermes:direct:../x',
  'agent:hermes:direct:abuse_seed', MAIN, 'x'.repeat(5_000), '🚀'.repeat(300), '%2e%2e%2f', '\r\nHost: evil', 'h~not-a-hash', 'hs1.', 'hs1.!!!!'];
const NASTY_VALUES: unknown[] = [null, true, false, 0, -1, 1.5, 1e12, Number.MAX_SAFE_INTEGER, -0, 'NaN', [], {}, [1, 2], { a: { b: { c: 1 } } }];

function nasty(rng: Rng): unknown {
  return rng.chance(0.55) ? rng.pick(NASTY_STRINGS) : rng.pick(NASTY_VALUES);
}

function forgedCursor(rng: Rng): string {
  return encodeCursor({
    sid: rng.pick(['abuse_seed', 'other', 'x'.repeat(300), 'run_x']),
    hc: rng.pick([null, 'garbage', Buffer.from(JSON.stringify([1, 'abuse_seed', rng.int(-5, 999)])).toString('base64url')]),
    before: rng.pick([null, 1, rng.int(1, 10_000), Number.MAX_SAFE_INTEGER]),
    skip: rng.int(0, 100_000),
  });
}

function plant(rng: Rng, i: number): Planted {
  const id = `fz-${rng.seed}-${i}`;
  const req = (method: unknown, params: unknown) => JSON.stringify({ type: 'req', id, method, params });
  switch (rng.int(0, 11)) {
    case 0: return { raw: rng.pick(['{', ']', '{"type":"req"', 'nul', '\u0000\u0001', '{"type":"req","id":"x","method":"chat.history","params":{"sessionKey":"agent:hermes:main",}}', '']), answerId: null, label: 'not JSON' };
    case 1: {
      const full = req('chat.history', { sessionKey: MAIN, limit: 5 });
      return { raw: full.slice(0, rng.int(1, full.length - 2)), answerId: null, label: 'cut short' };
    }
    case 2: return { raw: JSON.stringify(rng.pick([[], 42, 'req', null, true, [{ type: 'req', id, method: 'agents.list' }]])), answerId: null, label: 'not an object' };
    case 3: return { raw: JSON.stringify({ type: rng.pick(['res', 'event', 'REQ', 1, null]), id, method: 'agents.list', ok: true }), answerId: id, label: 'not a request' };
    case 4: return { raw: JSON.stringify({ type: 'req', id: rng.pick([42, '', 'i'.repeat(129), null, ['x']]), method: 'agents.list' }), answerId: null, label: 'bad id' };
    case 5: return { raw: req(rng.pick([undefined, '', 'chat send', 'chat.history\n', 'm'.repeat(129), '.hidden', '../x', 42, 'chät.history']), {}), answerId: id, label: 'bad method' };
    case 6: return { raw: req(rng.pick(['no.such.method', 'agents.create', 'connect', 'talk.catalog', 'Chat.Send']), {}), answerId: id, label: 'unknown, unadvertised or repeated method' };
    case 7: return { raw: JSON.stringify({ type: 'req', id, method: 'chat.history', params: rng.pick(['x', 42, [1], true]) }), answerId: id, label: 'params not an object' };
    case 8: return {
      raw: req('chat.history', {
        sessionKey: rng.chance(0.6) ? rng.pick([SEEDED, MAIN]) : nasty(rng),
        ...(rng.chance(0.5) ? { limit: rng.chance(0.5) ? rng.int(-3, 2_000) : nasty(rng) } : {}),
        ...(rng.chance(0.4) ? { maxBytes: rng.chance(0.5) ? rng.int(-3, 5_000) : nasty(rng) } : {}),
        ...(rng.chance(0.3) ? { maxChars: rng.chance(0.5) ? rng.int(-3, 600_000) : nasty(rng) } : {}),
        ...(rng.chance(0.5) ? { cursor: rng.chance(0.6) ? forgedCursor(rng) : nasty(rng) } : {}),
      }),
      answerId: id,
      label: 'chat.history with nonsense',
    };
    case 9: return {
      raw: req('chat.message.get', { sessionKey: rng.chance(0.5) ? SEEDED : nasty(rng), messageId: rng.pick(['h1', 'h0', 'h-1', 'h99999999999999999999', 'h1.5', 'x', '', 'h' + '9'.repeat(70), nasty(rng)]), ...(rng.chance(0.3) ? { maxChars: nasty(rng) } : {}) }),
      answerId: id,
      label: 'chat.message.get with nonsense',
    };
    case 10: return {
      raw: req(rng.pick(['chat.abort', 'sessions.list', 'agents.list']), { sessionKey: nasty(rng), runId: nasty(rng), limit: nasty(rng), spawnedBy: nasty(rng), search: nasty(rng) }),
      answerId: id,
      label: 'abort or list with nonsense',
    };
    default: return {
      raw: req('chat.send', {
        sessionKey: rng.chance(0.3) ? MAIN : nasty(rng),
        message: rng.pick(['', '   ', 42, null, 'x'.repeat(rng.int(1, 3_000))]),
        idempotencyKey: rng.pick([`k-${rng.int(1, 4)}`, '', 42, 'k'.repeat(600), nasty(rng)]),
        ...(rng.chance(0.2) ? { attachments: [{ type: 'image' }] } : {}),
      }),
      answerId: id,
      label: 'chat.send with nonsense',
    };
  }
}

describe('a client that sends garbage', () => {
  for (const s of seeds([1, 2, 3])) {
    it(`answers every request it can name, with a known error, and stays up (seed ${s})`, async () => {
      h = await startHarness({ seed });
      const c = await h.client();
      const rng = new Rng(s);
      const planted: Planted[] = [];
      for (let i = 0; i < 160; i++) {
        const frame = plant(rng, i);
        planted.push(frame);
        c.ws!.send(frame.raw);
      }
      const expected = planted.filter((p) => p.answerId !== null);
      await c.waitFor(() => expected.every((p) => responses(c, p.answerId!).length > 0), 15_000, 'every answer').catch(() => {});
      const unanswered = expected.filter((p) => responses(c, p.answerId!).length === 0);
      expect(unanswered.map((p) => `seed ${s}: ${p.label}: ${p.raw.slice(0, 160)}`)).toEqual([]);
      // One answer each, and every error one the protocol knows; never an internal error
      for (const p of expected) {
        const [answer, ...more] = responses(c, p.answerId!);
        expect(more, `seed ${s}: ${p.raw.slice(0, 120)}`).toEqual([]);
        if (!answer.ok) expect(KNOWN_CODES.has(answer.error!.code), `seed ${s}: ${answer.error!.code} ${answer.error!.message} for ${p.raw.slice(0, 120)}`).toBe(true);
      }
      expect(c.closeCode, `seed ${s}`).toBeNull();
      // The same connection still does real work
      const key = `after-fuzz-${s}`;
      await c.request('chat.send', { sessionKey: MAIN, message: 'still fine?', idempotencyKey: key });
      await c.waitForRunEnd(key, 10_000);
      expect(c.runKinds(key)).toContain('chat:final');
      const read = await c.request('chat.history', { sessionKey: SEEDED, limit: 100 }) as { messages: unknown[] };
      expect(read.messages).toHaveLength(24);
    }, 40_000);
  }

  it('answers a request whose params are nested very deep', async () => {
    h = await startHarness({ seed });
    const c = await h.client();
    const depth = 20_000;
    c.ws!.send(`{"type":"req","id":"deep","method":"chat.history","params":{"sessionKey":"${SEEDED}","limit":2,"x":${'['.repeat(depth)}${']'.repeat(depth)}}}`);
    await c.waitFor(() => responses(c, 'deep').length > 0, 5_000, 'the answer');
    expect(responses(c, 'deep')[0].ok).toBe(true);
  });

  // DEFECT (foundation, src/protocol/endpoint.ts onMessage with src/protocol/frameLog.ts): with
  // HERMES_SIDECAR_FRAME_LOG set, an inbound frame nested deeper than JSON.stringify can follow (a
  // 40 KB frame) parses, but the frame log's redaction (`redactFrame`, JSON.stringify) throws a
  // RangeError before the request is dispatched, so the request is never answered. Since the
  // foundation's db28364 the throw is caught and logged ("frame handling failed") instead of
  // escaping as an unhandled rejection; the missing answer remains. The frame log should never
  // throw ("a debugging aid must never take the sidecar down"), or the parse should refuse such
  // depth with an error answer. Expected to fail until the foundation fixes it.
  it.fails('answers that request with the frame log on, and lets no rejection escape [defect: frame log throws on deep frames]', async () => {
    const dir = await makeTempDir('hs09-deep');
    dirs.push(dir);
    const escaped: unknown[] = [];
    const saved = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', (reason) => { escaped.push(reason); });
    try {
      h = await startHarness({ seed, env: { HERMES_SIDECAR_FRAME_LOG: path.join(dir, 'frames.jsonl') } });
      const c = await h.client();
      const depth = 20_000;
      c.ws!.send(`{"type":"req","id":"deep","method":"chat.history","params":{"sessionKey":"${SEEDED}","x":${'['.repeat(depth)}${']'.repeat(depth)}}}`);
      await c.waitFor(() => responses(c, 'deep').length > 0, 500, 'the answer').catch(() => {});
      await sleep(50);
      expect(escaped).toEqual([]);
      expect(responses(c, 'deep')).toHaveLength(1);
    } finally {
      process.removeAllListeners('unhandledRejection');
      for (const listener of saved) process.on('unhandledRejection', listener);
    }
  });
});

describe('a client that floods, stalls or vanishes', () => {
  // Which bound refuses (the core's requests in flight, or HS-10's request rate) and with what
  // words is the bound's owner's to test (test/gateway/hardening.test.ts); here, that a flood gets
  // every request answered once, and costs the connection nothing
  it('answers each of a burst of 500 requests on one connection once, and keeps the connection', async () => {
    h = await startHarness({ seed });
    const c = await h.client();
    const ids: string[] = [];
    for (let i = 0; i < 500; i++) {
      const id = `flood-${i}`;
      ids.push(id);
      c.send({ type: 'req', id, method: i % 2 ? 'chat.history' : 'sessions.list', params: i % 2 ? { sessionKey: SEEDED, limit: 3 } : {} });
    }
    await c.waitFor(() => ids.every((id) => responses(c, id).length > 0), 15_000, 'every answer');
    await sleep(50);
    expect(ids.filter((id) => responses(c, id).length !== 1)).toEqual([]);
    const answers = ids.map((id) => responses(c, id)[0]);
    expect(answers.filter((f) => f.ok).length).toBeGreaterThan(0);
    for (const f of answers.filter((a) => !a.ok)) expect(f.error!.code).toBe('UNAVAILABLE');
    expect(c.closeCode).toBeNull();
    // Usable again once the burst is over
    const end = Date.now() + 5_000;
    let again: unknown = null;
    while (!again && Date.now() < end) {
      again = await c.request('agents.list', {}).catch(() => null);
      if (!again) await sleep(200);
    }
    expect(again).toMatchObject({ agents: expect.any(Array) });
  }, 30_000);

  // How many connections are let in is the hardening's to test (test/gateway/hardening.test.ts);
  // here, that every connection that goes is forgotten, however it goes
  it('forgets every connection that goes: closed, cut, or left in the middle of its handshake', async () => {
    h = await startHarness({ seed });
    const ready = await Promise.all(Array.from({ length: 12 }, () => h!.client()));
    const halfway: GatewayClient[] = [];
    for (let i = 0; i < 10; i++) {
      const c = new GatewayClient(h.sidecar.url);
      h.clients.push(c);
      halfway.push(c);
      await c.open();
    }
    await until(() => h!.sidecar.ctx.hub.size === 22, 'every connection open');
    ready.forEach((c, i) => (i % 2 ? c.close() : c.ws!.close(1000, 'bye')));
    for (const c of halfway) c.close();
    await until(() => h!.sidecar.ctx.hub.size === 0, 'every connection forgotten');
    expect(h.sidecar.ctx.hub.readyCount).toBe(0);
    const after = await h.client();
    expect(await after.request('agents.list', {})).toMatchObject({ agents: expect.any(Array) });
  });

  it('closes a client that stops reading once its backlog passes the bound, and serves the others', async () => {
    h = await startHarness({
      sidecar: { policy: { maxBufferedBytes: 1024 * 1024 } },
      seed: (fake) => {
        const session = fake.store.createSession({ id: 'big_rows' });
        for (let i = 0; i < 30; i++) fake.store.seedTurn(session.id, `q${i}`, `${String(i).repeat(20_000)}`);
      },
    });
    const reader = await h.client();
    const staller = await h.client();
    // The staller stops reading (ws resumes a paused raw socket on its own; its own pause holds); its requests still go out
    staller.ws!.pause();
    for (let i = 0; i < 400; i++) staller.send({ type: 'req', id: `stall-${i}`, method: 'chat.history', params: { sessionKey: 'agent:hermes:direct:big_rows', limit: 60, maxChars: 500_000 } });
    // Closed (1013): it is no longer served. Its socket goes when the close handshake times out (ws: 30 s),
    // since a peer that does not read never answers the close; until then it holds a connection slot.
    await until(() => h!.sidecar.ctx.hub.ready().length === 1, 'the staller closed', 20_000);
    const stalled = h.sidecar.ctx.hub.all().find((conn) => !conn.ready);
    expect(stalled?.phase).toBe('closed');
    const read = await reader.request('chat.history', { sessionKey: 'agent:hermes:direct:big_rows', limit: 2 }) as { messages: unknown[] };
    expect(read.messages.length).toBeGreaterThan(0);
  }, 30_000);

  it('keeps a run going when its client vanishes mid-tool, and does not trip on an answer with nobody to take it', async () => {
    h = await startHarness({ seed });
    const watcher = await h.client();
    const sender = await h.client();
    h.fake.store.scripts.push([{ tool: 'terminal', preview: 'sleep 1', result: 'ok', ms: 150 }, { delta: 'done' }, { complete: 'done' }]);
    await sender.request('chat.send', { sessionKey: MAIN, message: 'vanish', idempotencyKey: 'vanish-1' });
    await watcher.waitFor(() => watcher.runKinds('vanish-1').includes('agent:tool:start'));
    sender.ws!.terminate();
    await watcher.waitForRunEnd('vanish-1');
    expect(watcher.runKinds('vanish-1')).toContain('chat:final');
    // A slow read whose client is gone by the time it answers
    const leaver = await h.client();
    h.fake.delayNext('GET', '/api/sessions/:id/messages', 200);
    leaver.send({ type: 'req', id: 'gone', method: 'chat.history', params: { sessionKey: SEEDED } });
    await sleep(30);
    leaver.ws!.terminate();
    await sleep(300);
    await until(() => h!.sidecar.ctx.hub.size === 1, 'only the watcher left');
    expect(h.sidecar.ctx.runs.activeRuns()).toEqual([]);
    expect(await watcher.request('agents.list', {})).toMatchObject({ agents: expect.any(Array) });
  });
});

// ─── A Hermes that misbehaves ─────────────────────────────────────────────────

describe('a Hermes that answers garbage, hangs, closes or surprises', () => {
  /** Redirect target: it must never be asked anything (the key would go with it). */
  async function elsewhere(): Promise<{ url: string; hits: () => number; close(): Promise<void> }> {
    let hits = 0;
    const server = http.createServer((_req, res) => { hits += 1; res.end('{}'); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits: () => hits, close: () => new Promise((resolve) => server.close(() => resolve())) };
  }

  it('answers a history read with the right error for each, keeps the connection, and reads again after', async () => {
    const away = await elsewhere();
    try {
      const { h, proxy } = await startBehindProxy({ env: { HERMES_SIDECAR_HERMES_TIMEOUT_MS: '300' } });
      const c = await h.client();
      const messages = /\/api\/sessions\/abuse_seed\/messages$/;
      const cases: Array<[string, Parameters<HermesProxy['when']>[1], { code: string; retryable?: boolean }]> = [
        ['garbage', { kind: 'answer', status: 200, body: 'this is not json {' }, { code: 'UNAVAILABLE', retryable: false }],
        ['a wrong shape', { kind: 'answer', status: 200, body: JSON.stringify({ object: 'list', data: 'rows' }) }, { code: 'UNAVAILABLE', retryable: false }],
        ['rows that are not rows', { kind: 'answer', status: 200, body: JSON.stringify({ object: 'list', data: [1, 'x', null, { id: -1, role: 'user' }], pagination: { has_more: 'yes' } }) }, { code: 'OK' }],
        ['a 500 page of HTML', { kind: 'answer', status: 500, body: '<html>Internal Server Error</html>', contentType: 'text/html' }, { code: 'UNAVAILABLE', retryable: true }],
        ['a 502 from a proxy', { kind: 'answer', status: 502, body: 'Bad Gateway', contentType: 'text/plain' }, { code: 'UNAVAILABLE', retryable: true }],
        ['a 429', { kind: 'answer', status: 429, body: '{"error":{"message":"slow down","code":"rate_limited"}}' }, { code: 'UNAVAILABLE', retryable: true }],
        ['a status it never uses', { kind: 'answer', status: 418, body: '{"error":{"message":"teapot"}}' }, { code: 'INVALID_REQUEST' }],
        ['a redirect elsewhere', { kind: 'answer', status: 302, body: '', headers: { Location: `${away.url}/api/sessions/abuse_seed/messages` } }, { code: 'UNAVAILABLE' }],
        ['a body cut short', { kind: 'cut', length: 5_000, sent: 100 }, { code: 'UNAVAILABLE', retryable: true }],
        ['no answer at all', { kind: 'hang' }, { code: 'UNAVAILABLE', retryable: true }],
        ['an answer too large to hold', { kind: 'huge', bytes: 40 * 1024 * 1024 }, { code: 'UNAVAILABLE' }],
      ];
      for (const [label, action, want] of cases) {
        proxy.when(messages, action, { method: 'GET', times: 1 });
        const t0 = Date.now();
        const answer = await ask(c, 'chat.history', { sessionKey: SEEDED, limit: 5 }, 10_000);
        if (want.code === 'OK') {
          expect(answer.ok, label).toBe(true);
          expect((answer.payload as { messages: unknown[] }).messages, label).toEqual([]);
        } else {
          expect(answer.ok, label).toBe(false);
          expect(answer.error, label).toMatchObject({ code: want.code, ...(want.retryable !== undefined ? { retryable: want.retryable } : {}) });
          // Nothing of Hermes' own answer beyond a short, scrubbed message
          expect(answer.error!.message.length, label).toBeLessThanOrEqual(400);
        }
        expect(Date.now() - t0, label).toBeLessThan(5_000);
        expect(c.closeCode, label).toBeNull();
        proxy.clear();
        const again = await c.request('chat.history', { sessionKey: SEEDED, limit: 5 }) as { messages: unknown[] };
        expect(again.messages.length, `after ${label}`).toBe(5);
      }
      expect(away.hits()).toBe(0);
    } finally {
      await away.close();
    }
  }, 60_000);

  it('streams each event once when Hermes sends every frame twice', async () => {
    const { h, proxy } = await startBehindProxy();
    proxy.when(/\/v1\/runs\/[^/]+\/events$/, { kind: 'sse', frame: (block) => block + block });
    const c = await h.client();
    h.fake.store.scripts.push([{ delta: 'one ' }, { tool: 'terminal', preview: 'ls', result: 'a' }, { delta: 'two ' }, { delta: 'three' }, { complete: 'two three' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'twice', idempotencyKey: 'twice-1' });
    await c.waitForRunEnd('twice-1');
    const kinds = c.streamKinds('twice-1');
    expect(kinds.filter((k) => k === 'agent:tool:start')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'chat:final')).toHaveLength(1);
    const deltas = c.streamEvents('twice-1').filter((f) => f.event === 'chat' && (f.payload as { state: string }).state === 'delta');
    expect(deltas.map((f) => (f.payload as { deltaText?: string }).deltaText)).toEqual(['one ', 'two ', 'three']);
  });

  it('skips frames that are not events, and events it does not know, and still ends the run right', async () => {
    const { h, proxy } = await startBehindProxy();
    const junk = [
      'data: {not json\n\n',
      'data: {"no_event": true}\n\n',
      'data: {"event": "brand.new.event", "run_id": "x", "seq": 999999}\n\n',
      'event: weird\ndata: []\n\n',
      ': a comment\n\n',
    ];
    proxy.when(/\/v1\/runs\/[^/]+\/events$/, { kind: 'sse', frame: (block, i) => `${junk[i % junk.length]}${block}` });
    const c = await h.client();
    h.fake.store.scripts.push([{ delta: 'fine ' }, { delta: 'anyway' }, { complete: 'fine anyway' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'junk', idempotencyKey: 'junk-1' });
    await c.waitForRunEnd('junk-1');
    const final = c.streamEvents('junk-1').find((f) => f.event === 'chat' && (f.payload as { state: string }).state === 'final')!;
    expect(JSON.stringify(final.payload)).toContain('fine anyway');
  });

  it('resumes a stream Hermes cut in the middle of a frame, without a lost or repeated event', async () => {
    const { h, proxy } = await startBehindProxy();
    const c = await h.client();
    h.fake.store.scripts.push([{ delta: 'alpha ' }, { delta: 'beta ' }, { gate: 'cut' }, { delta: 'gamma' }, { complete: 'alpha beta gamma' }]);
    proxy.when(/\/v1\/runs\/[^/]+\/events$/, { kind: 'sse-cut', bytes: 260 }, { times: 1 });
    await c.request('chat.send', { sessionKey: MAIN, message: 'cut', idempotencyKey: 'cut-1' });
    await until(() => proxy.seen.filter((s) => s.includes('/events')).length >= 2, 'the stream reopened');
    h.fake.store.openGate('cut');
    await c.waitForRunEnd('cut-1');
    const deltas = c.streamEvents('cut-1').filter((f) => f.event === 'chat' && (f.payload as { state: string }).state === 'delta');
    expect(deltas.map((f) => (f.payload as { deltaText?: string }).deltaText).join('')).toBe('alpha beta gamma');
  });

  it('ends a run with what Hermes stored when its stream came out of order', async () => {
    const { h, proxy } = await startBehindProxy();
    // Swap each pair of event frames: the later one comes first
    let held: string | null = null;
    proxy.when(/\/v1\/runs\/[^/]+\/events$/, { kind: 'sse', frame: (block) => {
      if (!block.includes('"message.delta"')) return (held ? (() => { const out = held + block; held = null; return out; })() : block);
      if (held === null) {
        held = block;
        return '';
      }
      const out = block + held;
      held = null;
      return out;
    } });
    const c = await h.client();
    h.fake.store.scripts.push([{ delta: 'a' }, { delta: 'b' }, { delta: 'c' }, { delta: 'd' }, { complete: 'abcd' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'order', idempotencyKey: 'order-1' });
    await c.waitForRunEnd('order-1');
    const final = c.streamEvents('order-1').find((f) => f.event === 'chat' && (f.payload as { state: string }).state === 'final')!;
    expect((final.payload as { message: { content: Array<{ text: string }> } }).message.content[0].text).toBe('abcd');
    const read = await c.request('chat.history', { sessionKey: MAIN, limit: 5 }) as { messages: Array<{ role: string; content: Array<{ text?: string }> }> };
    expect(read.messages.at(-1)!.content.some((b) => b.text === 'abcd')).toBe(true);
  });

  it('keeps polling a run\'s status through garbage answers, and ends it once Hermes answers', async () => {
    const { h, proxy } = await startBehindProxy();
    const c = await h.client();
    h.fake.store.scripts.push([{ delta: 'x' }, { forgetStream: true }, { gate: 'poll' }, { complete: 'polled' }]);
    proxy.when(/^\/v1\/runs\/run_[0-9a-f]+$/, { kind: 'answer', status: 200, body: '[not, a, status' }, { method: 'GET', times: 4 });
    await c.request('chat.send', { sessionKey: MAIN, message: 'poll', idempotencyKey: 'poll-1' });
    await until(() => proxy.seen.filter((s) => /^GET \/v1\/runs\/run_[0-9a-f]+$/.test(s)).length >= 5, 'the polls');
    h.fake.store.openGate('poll');
    await c.waitForRunEnd('poll-1', 8_000);
    expect(c.streamKinds('poll-1')).toContain('chat:final');
    expect(h.sidecar.ctx.runs.activeRuns()).toEqual([]);
  });
});

describe('after all of it', () => {
  it('leaves no socket, server or timer of its own behind once closed', async () => {
    const count = () => {
      const tally: Record<string, number> = {};
      for (const kind of process.getActiveResourcesInfo()) tally[kind] = (tally[kind] ?? 0) + 1;
      return tally;
    };
    await sleep(50);
    const before = count();
    const { h: harness, proxy: p } = await startBehindProxy({ env: { HERMES_SIDECAR_PROBES_INTERVAL_MS: '20' } });
    const c = await harness.client();
    harness.fake.store.scripts.push([{ tool: 'terminal', preview: 'sleep', ms: 5_000 }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'leave', idempotencyKey: 'leave-1' });
    await c.waitFor(() => c.runKinds('leave-1').includes('agent:tool:start'));
    p.when(/\/messages$/, { kind: 'hang' }, { times: 1 });
    c.send({ type: 'req', id: 'hung', method: 'chat.history', params: { sessionKey: SEEDED } });
    await sleep(50);
    await harness.close();
    h = null;
    await p.close();
    proxy = null;
    await sleep(100);
    const after = count();
    for (const kind of ['TCPSocketWrap', 'TCPServerWrap', 'Timeout']) {
      expect(after[kind] ?? 0, kind).toBeLessThanOrEqual(before[kind] ?? 0);
    }
  });
});
