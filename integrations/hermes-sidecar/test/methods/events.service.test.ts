/**
 * Session polling, on fake timers against a stub Hermes: nothing is asked of Hermes while no
 * connection is subscribed, intervals back off and come back, subscriptions are per connection, capped and
 * dropped with it, and runs of the sidecar's are followed by their events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { digestText } from '../../src/core/bindings.js';
import type { RunEventListener } from '../../src/core/runManager.js';
import { HermesError } from '../../src/hermes/http.js';
import { invalidRequest } from '../../src/protocol/frames.js';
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
  /**
   * Hold the next head read (or list read) until the returned release is called. With `after`, the
   * head page is taken when the read arrives and only its answer is held (a slow response).
   */
  holdMessages(options?: { after?: boolean }): () => void;
  holdList(): () => void;
  holdResolve(): () => void;
  /** Sessions whose own read (GET /api/sessions/{id}) fails like a dropped connection. */
  failGet: Set<string>;
  /** A session id whose messages Hermes answers under another (the live tip after a rotation). */
  tips: Map<string, string>;
  holdGet(): () => void;
  /** Fields a session's own row has (GET /api/sessions/{id}): `archived`, `hidden`. */
  flags: Map<string, Partial<HermesSession>>;
  /** Keys directory.resolve refuses as an alias of another key's session. */
  refuseKeys: Set<string>;
  /** Hermes cut its list short (`has_more`). */
  listTruncated: { on: boolean };
  /** When each mapping was last stored (fake clock), and the most the map holds besides main. */
  stored: Map<string, number>;
  maxMapped: { n: number };
  /** The next directory.resolve of an unmapped key fails like a network error. */
  failResolve: { next: number };
  /** directory.resolve finds sessions but cannot store their mapping (the map is full). */
  mapFull: { on: boolean };
  /** Sessions Hermes deleted: a head read of one answers 404 `session_not_found`. */
  deleted: Set<string>;
  /** The sends the state holds for every key. */
  sends: Array<{ key: string; sessionKey: string; status: string; hermesRunId: string | null; userRowId: number | null; floorRowId: number | null; createdAt: number; textDigest?: string }>;
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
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
  const holds = {
    messages: [] as Array<{ gate: Promise<void>; after: boolean }>,
    list: [] as Array<Promise<void>>,
    resolve: [] as Array<Promise<void>>,
    get: [] as Array<Promise<void>>,
  };
  const stored = new Map<string, number>([[MAIN, Date.now()], [OTHER, Date.now()]]);
  const maxMapped = { n: Number.POSITIVE_INFINITY };
  /** Store a mapping as the state does: a new one when the map is full evicts the oldest stored direct mapping. */
  const store = (key: string, entry: { sessionId: string | null; lineageRootId: string | null }) => {
    if (!mapping.has(key) && key !== MAIN && mapping.size - 1 >= maxMapped.n) {
      let oldest: string | null = null;
      for (const [k] of mapping) if (k !== MAIN && (oldest === null || stored.get(k)! < stored.get(oldest)!)) oldest = k;
      if (oldest) mapping.delete(oldest);
    }
    mapping.set(key, entry);
    stored.set(key, Date.now());
  };
  const failResolve = { next: 0 };
  const mapFull = { on: false };
  const listTruncated = { on: false };
  const refuseKeys = new Set<string>();
  const flags = new Map<string, Partial<HermesSession>>();
  const failGet = new Set<string>();
  const tips = new Map<string, string>();
  const sends: Stub['sends'] = [];
  const deleted = new Set<string>();
  const ctx = {
    agentId: 'hermes',
    keys: new SessionKeys('hermes'),
    hub,
    log: silentLogger,
    hermes: {
      sessions: {
        async messages(sessionId: string, options: { limit: number }) {
          calls.push(`messages ${sessionId}`);
          const held = holds.messages.shift();
          if (held?.after) {
            const all = rows.get(sessionId) ?? [];
            const tail = all.slice(-options.limit);
            const answer = { sessionId, rows: tail, hasMore: all.length > tail.length, nextCursor: null };
            await held.gate;
            return answer;
          }
          if (held) await held.gate;
          if (failMessages.next) {
            const err = failMessages.next;
            failMessages.next = null;
            throw err;
          }
          if (deleted.has(sessionId)) throw new HermesError('http', 'gone', { status: 404, code: 'session_not_found' });
          const all = rows.get(sessionId) ?? [];
          const tail = all.slice(-options.limit);
          // Compression moved the conversation on: Hermes answers with the live tip's id
          return { sessionId: tips.get(sessionId) ?? sessionId, rows: tail, hasMore: all.length > tail.length, nextCursor: null };
        },
        async get(id: string) {
          calls.push(`get ${id}`);
          const held = holds.get.shift();
          if (held) await held;
          if (failGet.has(id)) throw new HermesError('network', 'reset');
          if (deleted.has(id) || !rows.has(id)) throw new HermesError('http', 'not found', { status: 404, code: 'session_not_found' });
          return { id, ...flags.get(id) };
        },
        async list() {
          calls.push('list');
          const answer = { sessions: [...sessions], hasMore: listTruncated.on };
          const held = holds.list.shift();
          if (held) await held;
          return answer;
        },
      },
    },
    state: {
      session: (key: string) => {
        const entry = mapping.get(key);
        return entry ? { key, ...entry, lastBoundRowId: 0 } : null;
      },
      sendsForSession: (key: string) => sends.filter((send) => send.sessionKey === key),
      putSession: (entry: { key: string; sessionId: string | null; lineageRootId: string | null }) => {
        store(entry.key, { sessionId: entry.sessionId, lineageRootId: entry.lineageRootId });
      },
      allSessions: () => [...mapping].map(([key, entry]) => ({ key, ...entry })),
      sessionByHermesId: (id: string) => {
        for (const [key, entry] of mapping) if (entry.sessionId === id || entry.lineageRootId === id) return { key, ...entry };
        return null;
      },
    },
    directory: {
      resolve: async (key: string) => {
        if (mapping.has(key)) return { key, ...mapping.get(key)! };
        if (refuseKeys.has(key)) throw invalidRequest('Hermes session s-main is the conversation agent:hermes:main; use that key');
        calls.push(`resolve ${key}`);
        const held = holds.resolve.shift();
        if (held) await held;
        if (failResolve.next > 0) {
          failResolve.next -= 1;
          throw new HermesError('network', 'unreachable');
        }
        const id = key.split(':').pop()!;
        if (!rows.has(id)) return null;
        if (mapFull.on) return { key, sessionId: id, lineageRootId: id };
        store(key, { sessionId: id, lineageRootId: id });
        return { key, ...mapping.get(key)! };
      },
      // Names a listed session and maps it on first sight, as core/sessionDirectory.ts keyFor does
      keyFor: (session: HermesSession) => {
        const root = session._lineage_root_id ?? session.id;
        for (const [key, entry] of mapping) if (entry.sessionId === session.id || entry.lineageRootId === root) return key;
        const key = `agent:hermes:direct:${root}`;
        store(key, { sessionId: session.id, lineageRootId: root });
        return key;
      },
      // Records the live tip a read answered with, as core/sessionDirectory.ts noteSessionId does
      noteSessionId: (key: string, id: string, expected?: string | null) => {
        const entry = mapping.get(key);
        if (!entry || entry.sessionId === id) return false;
        if (expected !== undefined && entry.sessionId !== expected) return false;
        mapping.set(key, { ...entry, sessionId: id });
        return true;
      },
      // The sessions the list shows, read through the directory as sessions.list reads them
      listHermes: async () => {
        const { sessions: listed } = await (ctx as unknown as { hermes: { sessions: { list(): Promise<{ sessions: HermesSession[] }> } } }).hermes.sessions.list();
        return listed.filter((x) => !x.hidden && !x.archived && !x.is_internal_child);
      },
      listHermesPage: async () => {
        const { sessions: listed, hasMore } = await (ctx as unknown as { hermes: { sessions: { list(): Promise<{ sessions: HermesSession[]; hasMore: boolean }> } } }).hermes.sessions.list();
        // The oldest unpinned session the read went through, hidden ones included (core/sessionDirectory.ts)
        const unpinned = listed.filter((x) => x.pinned !== true);
        const oldestActive = unpinned.length > 0 ? unpinned[unpinned.length - 1].last_active ?? null : null;
        return { sessions: listed.filter((x) => !x.hidden && !x.archived && !x.is_internal_child), truncated: hasMore, oldestActive };
      },
      rememberGone: (key: string) => {
        if (key.startsWith('agent:hermes:direct:') && !mapping.has(key)) mapping.set(key, { sessionId: null, lineageRootId: null });
      },
      forget: (key: string, expected?: string) => {
        const entry = mapping.get(key);
        if (!entry || (expected !== undefined && entry.sessionId !== expected)) return false;
        mapping.delete(key);
        return true;
      },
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
  const hold = (list: Array<Promise<void>>) => () => {
    const gate = deferred();
    list.push(gate.promise);
    return gate.release;
  };
  const holdMessages = (options: { after?: boolean } = {}) => {
    const gate = deferred();
    holds.messages.push({ gate: gate.promise, after: options.after === true });
    return gate.release;
  };
  return {
    ctx, hub, calls, rows, sessions, busy, emitRun, mapping, failMessages,
    holdMessages, holdList: hold(holds.list), holdResolve: hold(holds.resolve), failResolve, sends, deleted, mapFull, stored, maxMapped, listTruncated, refuseKeys, flags, failGet, tips, holdGet: hold(holds.get),
  };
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

describe('a read that was out when things changed', () => {
  it('an unsubscribe during the subscribe read is not undone when the read comes back', async () => {
    const a = connect(s.hub);
    const release = s.holdMessages();
    const answer = service.subscribe(a, MAIN);
    await vi.advanceTimersByTimeAsync(0);
    // The tab switched to another session before the answer came
    expect(service.unsubscribe(a, MAIN)).toBe(true);
    release();
    expect(await answer).toEqual({ subscribed: false, key: MAIN });
    expect(service.watched()).toEqual([]);
    const reads = s.calls.length;
    add(s, 's-main');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.calls.length).toBe(reads);
    expect(messagesOf(a)).toEqual([]);
  });

  it('of two subscribes for one key with an unsubscribe between, only the later one holds', async () => {
    const a = connect(s.hub);
    const first = s.holdMessages();
    const one = service.subscribe(a, MAIN);
    await vi.advanceTimersByTimeAsync(0);
    service.unsubscribe(a, MAIN);
    const two = service.subscribe(a, MAIN);
    first();
    expect(await one).toEqual({ subscribed: false, key: MAIN });
    expect(await two).toEqual({ subscribed: true, key: MAIN, agentId: 'hermes' });
    expect(service.watched().map((w) => [w.key, w.subscribers])).toEqual([[MAIN, 1]]);
  });

  it('a head page of a session the key has left is not delivered under the key', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    const old = add(s, 's-main', 'user', 'a row of the old session');
    const release = s.holdMessages();
    await vi.advanceTimersByTimeAsync(1_000);
    // main moved to another session while the read was out (a reset, a send after a delete)
    s.rows.set('s-new', []);
    const fresh = add(s, 's-new', 'user', 'a row of the new session');
    s.mapping.set(MAIN, { sessionId: 's-new', lineageRootId: 's-new' });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesOf(a)).not.toContain(`h${old.id}`);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(messagesOf(a)).toEqual([`h${fresh.id}`]);
  });

  it('a send that began posting while the head read was out holds its prompt back until it is bound', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    const release = s.holdMessages();
    await vi.advanceTimersByTimeAsync(1_000);
    // The send is being posted, and Hermes already stored its prompt
    s.sends.push({ key: 'k1', sessionKey: MAIN, status: 'posting', hermesRunId: null, userRowId: null, floorRowId: 0, createdAt: 1 });
    const prompt = add(s, 's-main', 'user', 'go');
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesOf(a)).toEqual([]);
    // Posted (binding the prompt is core/bindings.ts's, tested there and in events.gateway.test.ts)
    s.sends.length = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(messagesOf(a)).toEqual([`h${prompt.id}`]);
  });

  it('a direct key that could not be resolved for a moment is resolved again, and its subscriber told to read', async () => {
    s.rows.set('fresh', []);
    const key = 'agent:hermes:direct:fresh';
    const a = connect(s.hub);
    s.failResolve.next = 1;
    expect(await service.subscribe(a, key)).toMatchObject({ subscribed: true });
    expect(service.watched().find((w) => w.key === key)?.cursor).toBeNull();
    await vi.advanceTimersByTimeAsync(2_250);
    expect(s.calls.filter((c) => c === `resolve ${key}`)).toHaveLength(2);
    expect(noticesOf(a).map((n) => n.payload.phase)).toEqual(['message']);
    const row = add(s, 'fresh');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(messagesOf(a)).toEqual([`h${row.id}`]);
  });

  it('a list read that was out when a session was deleted does not map that session again', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.sessions.push({ id: 'x', message_count: 1, last_active: 5 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.mapping.has('agent:hermes:direct:x')).toBe(true);
    const release = s.holdList();
    await vi.advanceTimersByTimeAsync(5_000);
    // Deleted through the sidecar while the list read was out (sessions.delete drops the mapping)
    s.mapping.delete('agent:hermes:direct:x');
    s.sessions.length = 0;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.mapping.has('agent:hermes:direct:x')).toBe(false);
  });
});

describe('more reads overtaken by a change', () => {
  it('a 404 for a session the key left during the read is not taken for the key\'s session being deleted', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    const release = s.holdMessages();
    await vi.advanceTimersByTimeAsync(1_000);
    // The key moved to another, live session, and the one it left was deleted
    s.rows.set('s-new', []);
    s.mapping.set(OTHER, { sessionId: 's-new', lineageRootId: 's-new' });
    s.deleted.add('s-other');
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.mapping.get(OTHER)).toEqual({ sessionId: 's-new', lineageRootId: 's-new' });
    // Later its mapping is evicted, and a tab subscribes again: its live session is found again
    s.mapping.delete(OTHER);
    service.unsubscribe(a, OTHER);
    s.rows.set('other', s.rows.get('s-new')!);
    await service.subscribe(a, OTHER);
    expect(s.calls).toContain(`resolve ${OTHER}`);
  });

  it('a key whose found session cannot be stored (the map is full) costs one resolve per read, not a loop', async () => {
    s.rows.set('fresh', []);
    s.mapFull.on = true;
    const key = 'agent:hermes:direct:fresh';
    const a = connect(s.hub);
    expect(await service.subscribe(a, key)).toMatchObject({ subscribed: true });
    expect(s.calls.filter((c) => c === `resolve ${key}`).length).toBeLessThanOrEqual(3);
    const row = add(s, 'fresh');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(messagesOf(a)).toEqual([`h${row.id}`]);
  });
});

describe('a session deleted in Hermes while a tab shows it', () => {
  const quiet = (from: number) => s.calls.slice(from).filter((c) => c !== 'list');
  const phases = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) => noticesOf(conn).filter((n) => n.payload.phase === 'message');

  it('is told at once when another read found it gone, once, and is not read again', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    const before = s.calls.length;
    // A history read got Hermes' 404 and recorded the deletion in the mapping (methods/chat.ts)
    s.deleted.add('s-other');
    s.sessions.length = 0;
    s.mapping.set(OTHER, { sessionId: null, lineageRootId: null });
    await vi.advanceTimersByTimeAsync(250);
    expect(phases(a)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(quiet(before)).toEqual([]);
    expect(phases(a)).toHaveLength(1);
    expect(noticesOf(a).filter((n) => n.payload.reason === 'delete')).toHaveLength(1);
  });

  it('is told once when the list is first to show it gone, and is not read after that', async () => {
    const slow = new SessionEvents(s.ctx, { pollMs: 60_000, listPollMs: 5_000 });
    slow.start();
    try {
      const a = connect(s.hub);
      await slow.subscribe(a, OTHER);
      s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
      await vi.advanceTimersByTimeAsync(1_000);
      const before = s.calls.length;
      s.deleted.add('s-other');
      s.sessions.length = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(noticesOf(a).map((n) => n.payload.reason ?? n.payload.phase)).toEqual(['delete', 'message']);
      expect(quiet(before)).toEqual([]);
      // The tab's history read after the notice gets the 404 and records the deletion
      s.mapping.set(OTHER, { sessionId: null, lineageRootId: null });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(quiet(before)).toEqual([]);
      expect(phases(a)).toHaveLength(1);
    } finally {
      const closing = slow.close(10);
      await vi.advanceTimersByTimeAsync(20);
      await closing;
    }
  });

  it('is not read again after its first 404, and the list\'s later delete adds no second notice', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    s.deleted.add('s-other');
    s.sessions.length = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(phases(a)).toHaveLength(1);
    const reads = s.calls.filter((c) => c === 'messages s-other').length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.calls.filter((c) => c === 'messages s-other').length).toBe(reads);
    expect(phases(a)).toHaveLength(1);
  });

  it('after its own 404 it reads the session no more, a new subscribe included, and records the deletion in the mapping', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.deleted.add('s-other');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(phases(a)).toHaveLength(1);
    // Recorded through the directory's seam, so the history read the notice brings asks Hermes nothing
    expect(s.mapping.get(OTHER)).toEqual({ sessionId: null, lineageRootId: null });
    const reads = () => s.calls.filter((c) => c === 'messages s-other').length;
    const before = reads();
    service.unsubscribe(a, OTHER);
    expect(await service.subscribe(a, OTHER)).toMatchObject({ subscribed: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads()).toBe(before);
  });

  it('a new subscribe on a key whose session it saw go asks Hermes nothing to find it', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    // The list shows it gone, then the tab's history read gets Hermes' 404 and records the deletion
    s.deleted.add('s-other');
    s.sessions.length = 0;
    await vi.advanceTimersByTimeAsync(5_000);
    s.mapping.set(OTHER, { sessionId: null, lineageRootId: null });
    await vi.advanceTimersByTimeAsync(250);
    expect(phases(a)).toHaveLength(1);
    // The tab subscribes again (a reload)
    service.unsubscribe(a, OTHER);
    const before = s.calls.length;
    expect(await service.subscribe(a, OTHER)).toMatchObject({ subscribed: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(quiet(before)).toEqual([]);
  });

  it('a session that only left the list (archived, hidden) is read for a run of the sidecar\'s, and polled again once listed', async () => {
    const slow = new SessionEvents(s.ctx, { pollMs: 60_000, listPollMs: 5_000 });
    slow.start();
    try {
      const a = connect(s.hub);
      await slow.subscribe(a, OTHER);
      s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
      await vi.advanceTimersByTimeAsync(1_000);
      s.sessions.length = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(phases(a)).toHaveLength(1);
      const row = add(s, 's-other', 'user', 'a turn sent through the sidecar');
      s.emitRun({ runId: 'k2', sessionKey: OTHER, hermesRunId: 'run_2' }, { event: 'message.delta' }, { replayed: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(messagesOf(a)).toEqual([`h${row.id}`]);
      // Unarchived: it is listed again, and a row from elsewhere comes by the clock
      s.sessions.push({ id: 's-other', message_count: 2, last_active: 9 });
      await vi.advanceTimersByTimeAsync(10_000);
      const later = add(s, 's-other', 'assistant', 'from the CLI');
      s.sessions[0] = { id: 's-other', message_count: 3, last_active: 10 };
      await vi.advanceTimersByTimeAsync(20_000);
      expect(messagesOf(a)).toEqual([`h${row.id}`, `h${later.id}`]);
      expect(phases(a)).toHaveLength(1);
    } finally {
      const closing = slow.close(10);
      await vi.advanceTimersByTimeAsync(20);
      await closing;
    }
  });
});

describe('round 2: reads and state overtaken by a change', () => {
  const phases = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) => noticesOf(conn).filter((n) => n.payload.phase === 'message');

  it('a subscribe cancelled while its key is being resolved releases the watch, and its session is not read', async () => {
    s.rows.set('fresh', []);
    const key = 'agent:hermes:direct:fresh';
    const a = connect(s.hub);
    const release = s.holdResolve();
    const answer = service.subscribe(a, key);
    await vi.advanceTimersByTimeAsync(0);
    service.unsubscribe(a, key);
    expect(service.watched()).toEqual([]);
    release();
    expect(await answer).toEqual({ subscribed: false, key });
    expect(s.calls).not.toContain('messages fresh');
  });

  it('a settle read due while another read is out still happens once that read is back', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    const run = { runId: 'k9', sessionKey: MAIN, hermesRunId: 'run_9' };
    // The end-of-run read takes its page at once, and its answer comes 1.6 s later
    const release = s.holdMessages({ after: true });
    s.emitRun(run, { event: 'run.completed' }, { replayed: false });
    await vi.advanceTimersByTimeAsync(1_600);
    // A row stored after that page was taken, before its answer came
    const late = add(s, 's-main', 'assistant', 'committed after the end');
    release();
    await vi.advanceTimersByTimeAsync(300);
    expect(messagesOf(a)).toEqual([`h${late.id}`]);
  });

  it('a watched direct mapping is kept recent, so the state evicts an idle one before it', async () => {
    // Another mapping, stored just after the watched one and idle since
    s.rows.set('idle', []);
    s.mapping.set('agent:hermes:direct:idle', { sessionId: 'idle', lineageRootId: 'idle' });
    s.stored.set('agent:hermes:direct:idle', Date.now() + 1);
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // The map is full, and a new session is mapped (a list read, say)
    s.maxMapped.n = 2;
    s.sessions.push({ id: 'n1', message_count: 1, last_active: 1 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.mapping.has(OTHER)).toBe(true);
    expect(s.mapping.has('agent:hermes:direct:idle')).toBe(false);
    const row = add(s, 's-other', 'user', 'still followed');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(messagesOf(a)).toEqual([`h${row.id}`]);
  });

  it('a mapping that went and came back for the same conversation goes on from the cursor, sending no row twice', async () => {
    const seen = [add(s, 's-other', 'user', 'one'), add(s, 's-other', 'assistant', 'two')];
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    // Evicted; two reads go by while it is gone; then a history read finds it again (directory.resolve)
    s.mapping.delete(OTHER);
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(2_500);
    s.mapping.set(OTHER, { sessionId: 's-other', lineageRootId: 's-other' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(messagesOf(a)).toEqual([]);
    const row = add(s, 's-other', 'user', 'three');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(messagesOf(a)).toEqual([`h${row.id}`]);
    void seen;
  });

  it('a deletion found by a read that retries the start is told once', async () => {
    const a = connect(s.hub);
    s.failMessages.next = new HermesError('network', 'down');
    expect(await service.subscribe(a, OTHER)).toMatchObject({ subscribed: true });
    s.deleted.add('s-other');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(phases(a)).toHaveLength(1);
  });

  it('a read that was out when the list showed the session gone does not bring its clock reads back', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    // A head read is out when Hermes deletes the session and the list shows it gone
    const release = s.holdMessages({ after: true });
    await vi.advanceTimersByTimeAsync(1_000);
    s.deleted.add('s-other');
    s.sessions.length = 0;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(phases(a)).toHaveLength(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    const reads = s.calls.filter((c) => c === 'messages s-other').length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.calls.filter((c) => c === 'messages s-other').length).toBe(reads);
    expect(phases(a)).toHaveLength(1);
  });

  it('a list timer cancelled when the last tab goes is not kept', async () => {
    const timers = () => (Reflect.get(service, 'timers') as Set<unknown>).size;
    for (let i = 0; i < 20; i++) {
      const a = connect(s.hub);
      await service.subscribe(a, MAIN);
      disconnect(s.hub, a);
    }
    expect(timers()).toBe(0);
  });

  it('a first list read that was out when a session was deleted does not map that session again', async () => {
    s.rows.set('x', []);
    s.mapping.set('agent:hermes:direct:x', { sessionId: 'x', lineageRootId: 'x' });
    s.sessions.push({ id: 'x', message_count: 1, last_active: 5 });
    const a = connect(s.hub);
    const release = s.holdList();
    await service.subscribe(a, MAIN);
    await vi.advanceTimersByTimeAsync(1_000);
    // A history read got Hermes' 404 for x and dropped its mapping while the list read was out
    s.mapping.delete('agent:hermes:direct:x');
    s.sessions.length = 0;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.mapping.has('agent:hermes:direct:x')).toBe(false);
  });
});

describe('round 3', () => {
  const phases = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) => noticesOf(conn).filter((n) => n.payload.phase === 'message');
  const run = { runId: 'k3', sessionKey: OTHER, hermesRunId: 'run_3' };

  /** A service with a slow clock, OTHER subscribed and then gone from the list (archived). */
  async function archived(): Promise<{ slow: SessionEvents; a: ReturnType<typeof connect> }> {
    const slow = new SessionEvents(s.ctx, { pollMs: 60_000, listPollMs: 5_000 });
    slow.start();
    const a = connect(s.hub);
    await slow.subscribe(a, OTHER);
    s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    s.sessions.length = 0;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(phases(a)).toHaveLength(1);
    return { slow, a };
  }
  async function stop(slow: SessionEvents): Promise<void> {
    const closing = slow.close(10);
    await vi.advanceTimersByTimeAsync(20);
    await closing;
  }

  it('a settle read that falls due while the end read is out still reads an archived session', async () => {
    const { slow, a } = await archived();
    try {
      // The end-of-run read takes its page at once and answers 3 s later
      const release = s.holdMessages({ after: true });
      s.emitRun(run, { event: 'run.completed' }, { replayed: false });
      await vi.advanceTimersByTimeAsync(3_000);
      const late = add(s, 's-other', 'assistant', 'committed after the end');
      release();
      await vi.advanceTimersByTimeAsync(500);
      expect(messagesOf(a)).toEqual([`h${late.id}`]);
    } finally {
      await stop(slow);
    }
  });

  it('an archived session whose mapping is evicted is not taken for deleted: a run of the sidecar\'s there is still read', async () => {
    const { slow, a } = await archived();
    try {
      s.mapping.delete(OTHER);
      await vi.advanceTimersByTimeAsync(250);
      // A history read finds it again: Hermes still serves it by id
      s.mapping.set(OTHER, { sessionId: 's-other', lineageRootId: 's-other' });
      const row = add(s, 's-other', 'user', 'a turn sent through the sidecar');
      s.emitRun(run, { event: 'message.delta' }, { replayed: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(messagesOf(a)).toEqual([`h${row.id}`]);
      expect(phases(a)).toHaveLength(1);
    } finally {
      await stop(slow);
    }
  });

  it('a list answer taken before a deletion does not undo the deletion its 404 showed', async () => {
    const keep = connect(s.hub);
    await service.subscribe(keep, MAIN);
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    // The next list answer is taken now, with a row stored in s-other, and comes late
    s.sessions[0] = { id: 's-other', message_count: 1, last_active: 2 };
    const release = s.holdList();
    await vi.advanceTimersByTimeAsync(5_000);
    // Meanwhile Hermes deletes it, a head read gets the 404, and the tab leaves
    s.deleted.add('s-other');
    s.emitRun(run, { event: 'tool.completed' }, { replayed: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(phases(a)).toHaveLength(1);
    service.unsubscribe(a, OTHER);
    release();
    await vi.advanceTimersByTimeAsync(0);
    // A new tab on it, before any history read: the deletion holds, nothing is read
    const reads = () => s.calls.filter((c) => c === 'messages s-other').length;
    const before = reads();
    const b = connect(s.hub);
    await service.subscribe(b, OTHER);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads()).toBe(before);
    expect(phases(b)).toEqual([]);
  });

  it('a prompt that may be a send of the sidecar\'s but cannot be bound from the page is a read-again notice, not a row without its key', async () => {
    const small = new SessionEvents(s.ctx, SETTINGS, { headRows: 3 });
    small.start();
    try {
      const older = [add(s, 's-main', 'user', 'old'), add(s, 's-main', 'assistant', 'old reply'), add(s, 's-main', 'user', 'older still')];
      const a = connect(s.hub);
      await small.subscribe(a, MAIN);
      // Two sends with the same words, both posted (their POST answers came late), neither bound,
      // with floors the page does not reach
      const floor = older[0].id;
      const digest = digestText('go');
      s.sends.push(
        { key: 'kA', sessionKey: MAIN, status: 'running', hermesRunId: 'run_a', userRowId: null, floorRowId: floor, createdAt: 1, textDigest: digest },
        { key: 'kB', sessionKey: MAIN, status: 'running', hermesRunId: 'run_b', userRowId: null, floorRowId: floor, createdAt: 2, textDigest: digest },
      );
      add(s, 's-main', 'user', 'go');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(messagesOf(a)).toEqual([]);
      expect(phases(a)).toHaveLength(1);
      // A row nobody's send could be goes out as before
      const other = add(s, 's-main', 'assistant', 'an answer');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(messagesOf(a)).toEqual([`h${other.id}`]);
    } finally {
      const closing = small.close(10);
      await vi.advanceTimersByTimeAsync(20);
      await closing;
    }
  });
});

describe('round 4: a list Hermes cut short', () => {
  it('judges a missing session against the oldest unpinned session the read went through, hidden ones included, and asks Hermes', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.listTruncated.on = true;
    s.sessions.push(
      { id: 'x', message_count: 1, last_active: 300 },
      { id: 'y', message_count: 1, last_active: 200 },
      { id: 'z', message_count: 1, last_active: 100 },
      { id: 'h', message_count: 1, last_active: 50, hidden: true },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    // z is deleted: older than every session still shown, newer than the oldest the read went through
    s.rows.set('z', []);
    s.deleted.add('z');
    s.sessions.splice(2, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.calls).toContain('get z');
    expect(noticesOf(a).filter((n) => n.payload.reason === 'delete').map((n) => n.payload.sessionKey)).toEqual(['agent:hermes:direct:z']);
  });

  it('a watched session that only fell off a full page is not taken for deleted, however few sessions the page shows', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    // Hermes has more than one page of sessions; this page shows 30 of them (others filtered out)
    s.listTruncated.on = true;
    s.sessions.push({ id: 's-other', message_count: 1, last_active: 1 });
    for (let i = 0; i < 29; i++) s.sessions.unshift({ id: `busy${i}`, message_count: 1, last_active: 100 + i });
    await vi.advanceTimersByTimeAsync(1_000);
    // A newer session pushes s-other off the page; it is still there in Hermes
    s.sessions.pop();
    s.sessions.unshift({ id: 'newest', message_count: 0, last_active: 500 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(noticesOf(a).filter((n) => n.payload.sessionKey === OTHER)).toEqual([]);
    const row = add(s, 's-other', 'user', 'still followed');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messagesOf(a)).toEqual([`h${row.id}`]);
  });

  it('a session missing from a page Hermes cut short, newer than its oldest session, is told as deleted', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.listTruncated.on = true;
    s.sessions.push({ id: 'x', message_count: 1, last_active: 300 }, { id: 'y', message_count: 1, last_active: 200 }, { id: 'z', message_count: 1, last_active: 100 });
    await vi.advanceTimersByTimeAsync(1_000);
    s.rows.set('x', []);
    s.deleted.add('x');
    s.sessions.splice(0, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(noticesOf(a).filter((n) => n.payload.reason === 'delete').map((n) => n.payload.sessionKey)).toEqual(['agent:hermes:direct:x']);
  });
});

describe('round 5', () => {
  const phases = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) => noticesOf(conn).filter((n) => n.payload.phase === 'message');
  const deletes = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) => noticesOf(conn).filter((n) => n.payload.reason === 'delete').map((n) => n.payload.sessionKey);

  it('a pin Hermes appends past a cut-short list does not lower the edge: a session that fell off is not taken for deleted', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.listTruncated.on = true;
    s.sessions.push(
      { id: 'n1', message_count: 1, last_active: 300 },
      { id: 's-other', message_count: 1, last_active: 200 },
      // appended past the window (sessions.py:1436-1461), older than everything in it
      { id: 'pin', message_count: 1, last_active: 10, pinned: true },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    s.sessions.splice(1, 1);
    s.sessions.unshift({ id: 'n0', message_count: 0, last_active: 400 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deletes(a)).toEqual([]);
    expect(phases(a)).toEqual([]);
  });

  it('emits delete on a complete list (< LISTED_SESSIONS) even when a pinned session is present', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.listTruncated.on = false;
    s.sessions.push(
      { id: 'pin', message_count: 1, last_active: 300, pinned: true },
      { id: 'n1', message_count: 1, last_active: 250 },
      { id: 's-other', message_count: 1, last_active: 200 },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    // Delete the oldest unpinned unwatched session while a pin exists
    s.deleted.add('s-other');
    s.sessions.splice(2, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deletes(a)).toEqual([OTHER]);
  });

  it('confirms a missing session via GET on a truncated list with a pin instead of assuming deletion', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.listTruncated.on = true;
    s.sessions.push(
      { id: 'pin', message_count: 1, last_active: 300, pinned: true },
      { id: 'n1', message_count: 1, last_active: 250 },
      { id: 's-other', message_count: 1, last_active: 200 },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    // s-other falls out of a truncated window; GET confirms it still exists
    s.sessions.splice(2, 1);
    s.sessions.unshift({ id: 'n0', message_count: 0, last_active: 400 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deletes(a)).toEqual([]);
  });

  it('a session missing from a cut-short list with the stamp of its oldest session is not judged: Hermes breaks such ties itself', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.listTruncated.on = true;
    s.sessions.push({ id: 'x', message_count: 1, last_active: 300 }, { id: 'y', message_count: 1, last_active: 200 }, { id: 'tie', message_count: 1, last_active: 200 });
    await vi.advanceTimersByTimeAsync(1_000);
    s.sessions.splice(2, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deletes(a)).toEqual([]);
  });

  it('a settle read whose request failed for a moment is tried again for the run, on an archived session', async () => {
    const slow = new SessionEvents(s.ctx, { pollMs: 60_000, listPollMs: 5_000 });
    slow.start();
    try {
      const a = connect(s.hub);
      await slow.subscribe(a, OTHER);
      s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
      await vi.advanceTimersByTimeAsync(1_000);
      s.sessions.length = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      s.emitRun({ runId: 'k5', sessionKey: OTHER, hermesRunId: 'run_5' }, { event: 'run.completed' }, { replayed: false });
      await vi.advanceTimersByTimeAsync(0);
      // A row stored after the end read; the settle read's request fails once
      const late = add(s, 's-other', 'assistant', 'committed late');
      s.failMessages.next = new HermesError('network', 'reset');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(messagesOf(a)).toEqual([`h${late.id}`]);
    } finally {
      const closing = slow.close(10);
      await vi.advanceTimersByTimeAsync(20);
      await closing;
    }
  });

  it('a subscribe on a key the directory refuses as an alias is refused, and leaves no watch', async () => {
    const key = 'agent:hermes:direct:s-main';
    s.refuseKeys.add(key);
    const a = connect(s.hub);
    await expect(service.subscribe(a, key)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(service.watched()).toEqual([]);
  });

  it('a 404 that comes back after the mapping was evicted still records the deletion', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    const release = s.holdMessages();
    s.deleted.add('s-other');
    await vi.advanceTimersByTimeAsync(1_000);
    s.mapping.delete(OTHER);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.mapping.get(OTHER)).toEqual({ sessionId: null, lineageRootId: null });
    expect(phases(a)).toHaveLength(1);
  });

  it('a head page taken before the list showed the session gone is dropped, not sent after the notice', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    // A clock read takes its page (with a new row) and answers late; meanwhile the session goes
    add(s, 's-other', 'user', 'stored just before the delete');
    const release = s.holdMessages({ after: true });
    await vi.advanceTimersByTimeAsync(2_000);
    s.deleted.add('s-other');
    s.sessions.length = 0;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(phases(a)).toHaveLength(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesOf(a)).toEqual([]);
  });

  it('every due session gets a read within a few ticks, however many busy ones are due before it', async () => {
    const quick = new SessionEvents(s.ctx, { pollMs: 250, listPollMs: 60_000 });
    quick.start();
    try {
      const a = connect(s.hub);
      const keys: string[] = [];
      for (let i = 1; i <= 9; i++) {
        s.rows.set(`w${i}`, []);
        const key = `agent:hermes:direct:w${i}`;
        s.mapping.set(key, { sessionId: `w${i}`, lineageRootId: `w${i}` });
        s.busy.add(key);
        keys.push(key);
        await quick.subscribe(a, key);
      }
      const before = s.calls.length;
      await vi.advanceTimersByTimeAsync(10 * 250);
      const reads = (i: number) => s.calls.slice(before).filter((c) => c === `messages w${i}`).length;
      for (let i = 1; i <= 9; i++) expect(reads(i), `w${i}`).toBeGreaterThanOrEqual(2);
    } finally {
      const closing = quick.close(10);
      await vi.advanceTimersByTimeAsync(20);
      await closing;
    }
  });

  it('an archived session listed again is read again, its parked mark cleared with it', async () => {
    // No clock reads: what reads the session here is the list showing it again, and its new rows
    const slow = new SessionEvents(s.ctx, { pollMs: 60_000, listPollMs: 5_000 });
    slow.start();
    try {
      const a = connect(s.hub);
      await slow.subscribe(a, OTHER);
      s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
      await vi.advanceTimersByTimeAsync(1_000);
      s.sessions.length = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      // Evicted while archived, then unarchived: listed again and mapped again
      s.mapping.delete(OTHER);
      await vi.advanceTimersByTimeAsync(250);
      s.mapping.set(OTHER, { sessionId: 's-other', lineageRootId: 's-other' });
      s.sessions.push({ id: 's-other', message_count: 0, last_active: 2 });
      await vi.advanceTimersByTimeAsync(10_000);
      const row = add(s, 's-other', 'user', 'from the CLI, no run of the sidecar');
      s.sessions[0] = { id: 's-other', message_count: 1, last_active: 3 };
      await vi.advanceTimersByTimeAsync(20_000);
      expect(messagesOf(a)).toEqual([`h${row.id}`]);
    } finally {
      const closing = slow.close(10);
      await vi.advanceTimersByTimeAsync(20);
      await closing;
    }
  });
});

describe('round 6', () => {
  it('a conversation change whose first read failed is still told, once, before the new rows', async () => {
    const a = connect(s.hub);
    add(s, 's-main', 'user', 'in the old conversation');
    await service.subscribe(a, MAIN);
    // main moves to another session (a reset); the first read of it fails for a moment
    s.rows.set('s-new', []);
    const fresh = add(s, 's-new', 'user', 'in the new conversation');
    s.mapping.set(MAIN, { sessionId: 's-new', lineageRootId: 's-new' });
    s.failMessages.next = new HermesError('http', 'busy', { status: 503, code: 'busy' });
    await vi.advanceTimersByTimeAsync(250);
    expect(a.sent.filter((f) => f.event === 'session.message' || f.event === 'sessions.changed')).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_000);
    const told = a.sent.filter((f) => f.event === 'session.message' || (f.event === 'sessions.changed' && f.payload.phase === 'message'));
    expect(told.map((f) => f.event)).toEqual(['sessions.changed', 'session.message']);
    expect(messagesOf(a)).toEqual([`h${fresh.id}`]);
    // Later reads do not tell it again
    await vi.advanceTimersByTimeAsync(10_000);
    expect(noticesOf(a).filter((n) => n.payload.phase === 'message')).toHaveLength(1);
  });
});

describe('round 7: absence from a list that may be incomplete is asked about', () => {
  const deletes = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) => noticesOf(conn).filter((n) => n.payload.reason === 'delete').map((n) => n.payload.sessionKey);
  const phases = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) => noticesOf(conn).filter((n) => n.payload.phase === 'message');

  it('a live session missing from within the window (two reads that disagree) is not told as deleted, and stays followed', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.listTruncated.on = true;
    s.sessions.push({ id: 'n1', message_count: 1, last_active: 300 }, { id: 's-other', message_count: 1, last_active: 200 }, { id: 'old', message_count: 1, last_active: 100 });
    await vi.advanceTimersByTimeAsync(1_000);
    // The backfill read skipped s-other: it is missing, newer than the oldest the read went through
    s.sessions.splice(1, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.calls).toContain('get s-other');
    expect(deletes(a)).toEqual([]);
    expect(phases(a)).toEqual([]);
    // Still followed on the clock, and in the list again it is no news
    s.sessions.splice(1, 0, { id: 's-other', message_count: 1, last_active: 200 });
    const row = add(s, 's-other', 'user', 'still followed');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(messagesOf(a)).toEqual([`h${row.id}`]);
    expect(deletes(a)).toEqual([]);
  });

  it('a session missing because it was archived is told as gone from the list, as before', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.listTruncated.on = true;
    s.sessions.push({ id: 'n1', message_count: 1, last_active: 300 }, { id: 's-other', message_count: 1, last_active: 200 }, { id: 'old', message_count: 1, last_active: 100 });
    await vi.advanceTimersByTimeAsync(1_000);
    s.flags.set('s-other', { archived: true });
    s.sessions.splice(1, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deletes(a)).toEqual([OTHER]);
    expect(phases(a)).toHaveLength(1);
  });

  it('a deletion Hermes confirms is recorded for the key, so the history read the notice brings asks nothing', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.listTruncated.on = true;
    s.sessions.push({ id: 'n1', message_count: 1, last_active: 300 }, { id: 's-other', message_count: 1, last_active: 200 }, { id: 'old', message_count: 1, last_active: 100 });
    await vi.advanceTimersByTimeAsync(1_000);
    s.deleted.add('s-other');
    s.sessions.splice(1, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deletes(a)).toEqual([OTHER]);
    expect(s.mapping.get(OTHER)).toEqual({ sessionId: null, lineageRootId: null });
  });
});

describe('round 8', () => {
  const deletes = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) => noticesOf(conn).filter((n) => n.payload.reason === 'delete').map((n) => n.payload.sessionKey);
  const phases = (conn: { sent: Array<{ event: string; payload: Record<string, unknown> }> }) => noticesOf(conn).filter((n) => n.payload.phase === 'message');
  async function stop(x: SessionEvents): Promise<void> {
    const closing = x.close(10);
    await vi.advanceTimersByTimeAsync(20);
    await closing;
  }

  it('a watched session gone from a list with no usable edge (only a pin left) is asked about', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, OTHER);
    s.listTruncated.on = true;
    s.sessions.push({ id: 'pin', message_count: 1, last_active: 300, pinned: true }, { id: 's-other', message_count: 1, last_active: 200 });
    await vi.advanceTimersByTimeAsync(1_000);
    // Archived: only the pin is listed now
    s.flags.set('s-other', { archived: true });
    s.sessions.splice(1, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.calls).toContain('get s-other');
    expect(deletes(a)).toEqual([OTHER]);
    expect(phases(a)).toHaveLength(1);
  });

  it('an archived session stays off the clock across a rotation a run of the sidecar\'s shows', async () => {
    const slow = new SessionEvents(s.ctx, { pollMs: 1_000, listPollMs: 5_000 });
    slow.start();
    try {
      const a = connect(s.hub);
      await slow.subscribe(a, OTHER);
      s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
      await vi.advanceTimersByTimeAsync(1_000);
      s.sessions.length = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      // A run's read finds the conversation rotated to a new tip
      s.tips.set('s-other', 's-tip');
      s.emitRun({ runId: 'k8', sessionKey: OTHER, hermesRunId: 'run_8' }, { event: 'tool.completed' }, { replayed: false });
      await vi.advanceTimersByTimeAsync(0);
      const reads = () => s.calls.filter((c) => c.startsWith('messages ')).length;
      await vi.advanceTimersByTimeAsync(5_000);
      const before = reads();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reads()).toBe(before);
    } finally {
      await stop(slow);
    }
  });

  it('a prompt that may belong to a send whose POST got no answer is a read-again notice, not a row without its key', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.sends.push({ key: 'kL', sessionKey: MAIN, status: 'lost', hermesRunId: null, userRowId: null, floorRowId: 0, createdAt: 1, textDigest: digestText('go'), postAttempted: true } as Stub['sends'][number]);
    add(s, 's-main', 'user', 'go');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(messagesOf(a)).toEqual([]);
    expect(phases(a)).toHaveLength(1);
  });

  it('a run read made at once that fails is tried again for the run, on an archived session', async () => {
    const slow = new SessionEvents(s.ctx, { pollMs: 60_000, listPollMs: 5_000 });
    slow.start();
    try {
      const a = connect(s.hub);
      await slow.subscribe(a, OTHER);
      s.sessions.push({ id: 's-other', message_count: 0, last_active: 1 });
      await vi.advanceTimersByTimeAsync(1_000);
      s.sessions.length = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      const row = add(s, 's-other', 'assistant', 'a tool call');
      s.failMessages.next = new HermesError('network', 'reset');
      s.emitRun({ runId: 'k9', sessionKey: OTHER, hermesRunId: 'run_9' }, { event: 'tool.completed' }, { replayed: false });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(messagesOf(a)).toEqual([`h${row.id}`]);
    } finally {
      await stop(slow);
    }
  });

  it('sessions left undecided by failed requests do not keep others from being asked', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.listTruncated.on = true;
    const ids = ['m1', 'm2', 'm3', 'm4', 'm5'];
    s.sessions.push({ id: 'n', message_count: 1, last_active: 900 });
    ids.forEach((id, i) => { s.rows.set(id, []); s.sessions.push({ id, message_count: 1, last_active: 800 - i }); });
    s.sessions.push({ id: 'old', message_count: 1, last_active: 10 });
    await vi.advanceTimersByTimeAsync(1_000);
    // All five go from the list; Hermes does not answer for the first four, the fifth was archived
    for (const id of ids.slice(0, 4)) s.failGet.add(id);
    s.flags.set('m5', { archived: true });
    s.sessions.splice(1, 5);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deletes(a)).toEqual(['agent:hermes:direct:m5']);
  });

  it('a confirmation that answers after list polling stopped records nothing', async () => {
    const a = connect(s.hub);
    await service.subscribe(a, MAIN);
    s.listTruncated.on = true;
    // x is listed and mapped, and nobody watches it: only the list's confirmation can record it
    s.rows.set('x', []);
    s.sessions.push({ id: 'n1', message_count: 1, last_active: 300 }, { id: 'x', message_count: 1, last_active: 200 }, { id: 'old', message_count: 1, last_active: 100 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.mapping.get('agent:hermes:direct:x')).toEqual({ sessionId: 'x', lineageRootId: 'x' });
    const release = s.holdGet();
    s.deleted.add('x');
    s.sessions.splice(1, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.calls).toContain('get x');
    // The last tab goes while Hermes is asked: the list stops
    disconnect(s.hub, a);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.mapping.get('agent:hermes:direct:x')).toEqual({ sessionId: 'x', lineageRootId: 'x' });
  });
});
