/**
 * HS-07's polling, on fake timers against a stub Hermes: nothing is asked of Hermes while no
 * connection is subscribed, intervals back off and come back, subscriptions are per connection, capped and
 * dropped with it, and runs of the sidecar's are followed by their events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { RunEventListener } from '../../src/core/runManager.js';
import { HermesError } from '../../src/hermes/http.js';
import type { HermesMessageRow, HermesSession } from '../../src/hermes/types.js';
import { silentLogger } from '../../src/log.js';
import { SessionKeys } from '../../src/mapping/sessionKeys.js';
import type { SidecarContext } from '../../src/methods/context.js';
import { SessionEvents } from '../../src/methods/events/service.js';
import { Connection } from '../../src/protocol/connection.js';
import { ConnectionHub } from '../../src/protocol/hub.js';

const MAIN = 'agent:hermes:main';
const OTHER = 'agent:hermes:direct:other';
const SETTINGS = { pollMs: 1_000, listPollMs: 5_000 };

interface Stub {
  ctx: SidecarContext;
  hub: ConnectionHub;
  calls: string[];
  rows: Map<string, HermesMessageRow[]>;
  sessions: HermesSession[];
  busy: Set<string>;
  emitRun: RunEventListener;
  mapping: Map<string, { sessionId: string | null; lineageRootId: string | null }>;
  failMessages: { next: HermesError | null };
}

function stub(): Stub {
  const hub = new ConnectionHub();
  const calls: string[] = [];
  const rows = new Map<string, HermesMessageRow[]>([['s-main', []], ['s-other', []]]);
  const sessions: HermesSession[] = [];
  const busy = new Set<string>();
  const listeners = new Set<RunEventListener>();
  const mapping = new Map<string, { sessionId: string | null; lineageRootId: string | null }>([
    [MAIN, { sessionId: 's-main', lineageRootId: 's-main' }],
    [OTHER, { sessionId: 's-other', lineageRootId: 's-other' }],
  ]);
  const failMessages = { next: null as HermesError | null };
  const ctx = {
    agentId: 'hermes',
    keys: new SessionKeys('hermes'),
    hub,
    log: silentLogger,
    hermes: {
      sessions: {
        async messages(sessionId: string, options: { limit: number }) {
          calls.push(`messages ${sessionId}`);
          if (failMessages.next) {
            const err = failMessages.next;
            failMessages.next = null;
            throw err;
          }
          const all = rows.get(sessionId) ?? [];
          const tail = all.slice(-options.limit);
          return { sessionId, rows: tail, hasMore: all.length > tail.length, nextCursor: null };
        },
        async list() {
          calls.push('list');
          return { sessions: [...sessions], hasMore: false };
        },
      },
    },
    state: {
      session: (key: string) => {
        const entry = mapping.get(key);
        return entry ? { key, ...entry, lastBoundRowId: 0 } : null;
      },
      sendsForSession: () => [],
    },
    directory: {
      resolve: async (key: string) => (mapping.has(key) ? { key, ...mapping.get(key)! } : null),
      keyFor: (session: HermesSession) => `agent:hermes:direct:${session.id}`,
      noteSessionId: () => false,
      invalidate: () => {},
    },
    runs: {
      isBusy: (key: string) => busy.has(key),
      onEvent: (listener: RunEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as SidecarContext;
  const emitRun: RunEventListener = (run, event, info) => {
    for (const listener of listeners) listener(run, event, info);
  };
  return { ctx, hub, calls, rows, sessions, busy, emitRun, mapping, failMessages };
}

let nextConn = 0;
/** A ready connection on a socket that records what it is sent. */
function connect(hub: ConnectionHub, scopes = ['operator.read']): Connection & { sent: Array<{ event: string; payload: Record<string, unknown> }> } {
  const sent: Array<{ event: string; payload: Record<string, unknown> }> = [];
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string) => {
      const frame = JSON.parse(data) as { event: string; payload: Record<string, unknown> };
      sent.push({ event: frame.event, payload: frame.payload });
    },
    close: () => {},
    terminate: () => {},
  } as unknown as WebSocket;
  const conn = new Connection(`c${++nextConn}`, ws, 'nonce', { maxBufferedBytes: 1 << 20 }) as Connection & { sent: typeof sent };
  conn.sent = sent;
  conn.scopes = new Set(scopes);
  hub.add(conn);
  conn.phase = 'ready';
  hub.markReady(conn);
  return conn;
}

function disconnect(hub: ConnectionHub, conn: Connection): void {
  conn.phase = 'closed';
  hub.delete(conn);
}

let rowId = 100;
const add = (s: Stub, sessionId: string, role = 'assistant', content = 'text') => {
  const r: HermesMessageRow = { id: ++rowId, role, content, session_id: sessionId };
  s.rows.get(sessionId)!.push(r);
  return r;
};

const messagesOf = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) =>
  conn.sent.filter((f) => f.event === 'session.message').map((f) => (f.payload.message as { __openclaw: { id: string } }).__openclaw.id);
const noticesOf = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) =>
  conn.sent.filter((f) => f.event === 'sessions.changed');

let s: Stub;
let service: SessionEvents;

beforeEach(() => {
  vi.useFakeTimers();
  s = stub();
  service = new SessionEvents(s.ctx, SETTINGS);
  service.start();
});

afterEach(async () => {
  const closing = service.close(10);
  await vi.advanceTimersByTimeAsync(20);
  await closing;
  vi.useRealTimers();
});

describe('with no tab open', () => {
  it('asks Hermes nothing, however long it waits', async () => {
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('asks nothing for a connection that never subscribes (Nerve\'s server keeps one open)', async () => {
    connect(s.hub, ['operator.read', 'operator.write', 'operator.admin']);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops asking once the last subscriber goes, and starts again with the next', async () => {
    const server = connect(s.hub);
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.calls.length).toBeGreaterThan(0);
    disconnect(s.hub, a);
    const before = s.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.calls.length).toBe(before);
    expect(service.watched()).toEqual([]);
    expect(service.listPolling).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    expect(s.hub.readyCount).toBe(1);
    void server;

    const b = connect(s.hub);
    await service.subscribe(b, MAIN);
    await vi.advanceTimersByTimeAsync(1_000);
    // The start read on subscribe, then the list and the next head read at the base interval
    expect(s.calls.slice(before)[0]).toBe('messages s-main');
    expect(s.calls.slice(before).filter((c) => c === 'list')).toEqual(['list']);
  });
});

describe('the session list', () => {
  it('backs off while nothing changes, to four times the base, and comes back after a change', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    const lists = () => s.calls.filter((c) => c === 'list').length;
    s.sessions.push({ id: 'one', message_count: 1, last_active: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lists()).toBe(1);
    const intervals: number[] = [];
    for (let i = 0; i < 4; i++) {
      intervals.push(service.currentListInterval);
      const n = lists();
      await vi.advanceTimersByTimeAsync(service.currentListInterval);
      expect(lists()).toBe(n + 1);
    }
    expect(intervals).toEqual([5_000, 10_000, 20_000, 20_000]);
    s.sessions.unshift({ id: 'two', message_count: 0, last_active: 2 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(service.currentListInterval).toBe(5_000);
    expect(noticesOf(a)).toEqual([{ event: 'sessions.changed', payload: { sessionKey: 'agent:hermes:direct:two', agentId: 'hermes', reason: 'create', ts: expect.any(Number) } }]);
  });

  it('tells every reading client of created, renamed and deleted sessions; not one without the read scope', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    const blind = connect(s.hub, ['operator.approvals']);
    s.sessions.push({ id: 'x', title: 'X', message_count: 1, last_active: 5 }, { id: 'y', message_count: 1, last_active: 4 });
    await vi.advanceTimersByTimeAsync(1_000);
    s.sessions.splice(0, 2, { id: 'x', title: 'Renamed', message_count: 1, last_active: 5 }, { id: 'z', message_count: 0, last_active: 6 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(noticesOf(a).map((n) => `${n.payload.reason} ${n.payload.sessionKey}`)).toEqual([
      'delete agent:hermes:direct:y',
      'patch agent:hermes:direct:x',
      'create agent:hermes:direct:z',
    ]);
    expect(noticesOf(blind)).toEqual([]);
  });

  it('says nothing for the first read, which is only the start', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.sessions.push({ id: 'x', message_count: 1, last_active: 5 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.sent).toEqual([]);
  });
});

describe('subscriptions', () => {
  it('read the head first and hand out only rows stored after it, each once, in order', async () => {
    add(s, 's-main', 'user', 'old prompt');
    const a = connect(s.hub);
    expect(await service.subscribe(a, MAIN)).toEqual({ subscribed: true, key: MAIN, agentId: 'hermes' });
    expect(s.calls).toEqual(['messages s-main']);
    const r1 = add(s, 's-main', 'user', 'from the CLI');
    const r2 = add(s, 's-main', 'assistant', 'answer');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(messagesOf(a)).toEqual([`h${r1.id}`, `h${r2.id}`]);
    const first = a.sent.find((f) => f.event === 'session.message')!;
    expect(first.payload).toEqual({
      sessionKey: MAIN, agentId: 'hermes', messageId: `h${r1.id}`,
      message: { role: 'user', content: [{ type: 'text', text: 'from the CLI' }], timestamp: 0, __openclaw: { id: `h${r1.id}` } },
    });
  });

  it('back off to eight times the base while the session is quiet, and come back after a row', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    const reads = () => s.calls.filter((c) => c === 'messages s-other').length;
    // The subscribe read is the start, at 0
    const at: number[] = [0];
    let last = reads();
    for (let t = 0; t < 60_000; t += 250) {
      await vi.advanceTimersByTimeAsync(250);
      if (reads() !== last) {
        at.push(t + 250);
        last = reads();
      }
    }
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    expect(gaps.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
    add(s, 's-other');
    for (let t = 0; t < 8_000 && messagesOf(a).length === 0; t += 250) await vi.advanceTimersByTimeAsync(250);
    expect(messagesOf(a)).toHaveLength(1);
    expect(service.watched().find((w) => w.key === OTHER)?.interval).toBe(1_000);
  });

  it('belong to the connection: a second one gets its own, and closing drops them', async () => {
    const a = connect(s.hub);
    const b = connect(s.hub);
    await service.subscribe(a, MAIN);
    await service.subscribe(b, MAIN);
    await service.subscribe(b, OTHER);
    expect(service.watched().map((w) => [w.key, w.subscribers])).toEqual([[MAIN, 2], [OTHER, 1]]);
    disconnect(s.hub, b);
    expect(service.watched().map((w) => [w.key, w.subscribers])).toEqual([[MAIN, 1]]);
    expect(service.unsubscribe(a, MAIN)).toBe(true);
    expect(service.unsubscribe(a, MAIN)).toBe(false);
    expect(service.watched()).toEqual([]);
  });

  it('keep a connection\'s newest subscriptions, and refuse past the total cap', async () => {
    const small = new SessionEvents(s.ctx, SETTINGS, { maxKeysPerConnection: 2, maxWatches: 3 });
    small.start();
    const a = connect(s.hub);
    for (const k of ['a', 'b', 'c']) await small.subscribe(a, `agent:hermes:direct:${k}`);
    expect(small.watched().map((w) => w.key)).toEqual(['agent:hermes:direct:b', 'agent:hermes:direct:c']);
    const b = connect(s.hub);
    await small.subscribe(b, 'agent:hermes:direct:d');
    await expect(small.subscribe(b, 'agent:hermes:direct:e')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const closing = small.close(10);
    await vi.advanceTimersByTimeAsync(20);
    await closing;
  });

  it('a subscriber that joined while Hermes was down is told to read again once the start is known', async () => {
    const a = connect(s.hub);
    s.failMessages.next = new HermesError('network', 'down');
    expect(await service.subscribe(a, MAIN)).toMatchObject({ subscribed: true });
    expect(a.sent).toEqual([]);
    add(s, 's-main');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(noticesOf(a).map((n) => n.payload)).toEqual([{ sessionKey: MAIN, agentId: 'hermes', phase: 'message', ts: expect.any(Number) }]);
    expect(messagesOf(a)).toEqual([]);
  });

  it('a deleted session is reported once and not asked about again', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.failMessages.next = new HermesError('http', 'gone', { status: 404, code: 'session_not_found' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(noticesOf(a).map((n) => n.payload.phase)).toEqual(['message']);
    const reads = () => s.calls.filter((c) => c.startsWith('messages')).length;
    const before = reads();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads()).toBe(before);
    expect(noticesOf(a).filter((n) => n.payload.phase === 'message')).toHaveLength(1);
  });

  it('a rewrite under the cursor (compaction) is a "read again" notice, not the copies', async () => {
    add(s, 's-main', 'user');
    add(s, 's-main', 'assistant');
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.rows.set('s-main', []);
    add(s, 's-main', 'user');
    add(s, 's-main', 'assistant');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(messagesOf(a)).toEqual([]);
    expect(noticesOf(a)).toHaveLength(1);
    const r = add(s, 's-main');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(messagesOf(a)).toEqual([`h${r.id}`]);
  });

  it('main before its first send: every row of the session that comes is new', async () => {
    s.mapping.set(MAIN, { sessionId: null, lineageRootId: null });
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    expect(s.calls).toEqual([]);
    s.rows.set('s-new', []);
    const prompt = add(s, 's-new', 'user', 'first');
    s.mapping.set(MAIN, { sessionId: 's-new', lineageRootId: 's-new' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(messagesOf(a)).toEqual([`h${prompt.id}`]);
  });
});

describe('runs of the sidecar\'s', () => {
  const run = { runId: 'k1', sessionKey: MAIN, hermesRunId: 'run_1' };

  it('are followed by their events: the first, tool start and result, and the end with a read after it', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.calls.length = 0;
    const prompt = add(s, 's-main', 'user', 'go');
    s.emitRun(run, { event: 'message.delta', delta: 'x' }, { replayed: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesOf(a)).toEqual([`h${prompt.id}`]);
    s.emitRun(run, { event: 'message.delta', delta: 'y' }, { replayed: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.calls).toHaveLength(1);
    const call = add(s, 's-main', 'assistant');
    const result = add(s, 's-main', 'tool');
    s.emitRun(run, { event: 'tool.completed' }, { replayed: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesOf(a)).toEqual([`h${prompt.id}`, `h${call.id}`, `h${result.id}`]);
    s.emitRun(run, { event: 'run.completed' }, { replayed: false });
    await vi.advanceTimersByTimeAsync(0);
    const late = add(s, 's-main', 'assistant', 'the answer');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(messagesOf(a)).toEqual([`h${prompt.id}`, `h${call.id}`, `h${result.id}`, `h${late.id}`]);
  });

  it('are chased for their prompt when the session turns busy, before any event', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.busy.add(MAIN);
    await vi.advanceTimersByTimeAsync(250);
    const prompt = add(s, 's-main', 'user', 'go');
    await vi.advanceTimersByTimeAsync(500);
    expect(messagesOf(a)).toEqual([`h${prompt.id}`]);
  });

  it('do not trigger reads from replayed events, or for sessions nobody watches', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.calls.length = 0;
    s.emitRun(run, { event: 'tool.completed' }, { replayed: false });
    s.emitRun({ ...run, sessionKey: OTHER }, { event: 'tool.completed' }, { replayed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.calls).toEqual([]);
  });
});
