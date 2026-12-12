/**
 * chat.history paging over the fake Hermes: every walk, whatever the limit and byte budget, gives
 * the entries of one full read, in order, each once, with no cursor exactly at the start.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readHistoryPage } from '../../src/core/historyReader.js';
import { createHermesClient, type HermesClient } from '../../src/hermes/client.js';
import { decodeCursor, utf8Bytes, type PageCursor } from '../../src/mapping/paging.js';
import { noBindings, type TranscriptEntry } from '../../src/mapping/transcript.js';
import { FAKE_API_KEY, startFakeHermes, type FakeHermes } from '../fake-hermes/index.js';
import type { SessionsApi } from '../../src/hermes/sessions.js';
import type { HermesMessagesPage } from '../../src/hermes/types.js';

let fake: FakeHermes;
let client: HermesClient;
let sessionId: string;

class Rng {
  private state: number;
  constructor(seed: number) { this.state = seed >>> 0; }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(lo: number, hi: number): number { return lo + Math.floor(this.next() * (hi - lo + 1)); }
}

beforeAll(async () => {
  fake = await startFakeHermes();
  client = createHermesClient({ baseUrl: new URL(fake.url), apiKey: FAKE_API_KEY, timeoutMs: 2_000 });
  const rng = new Rng(7);
  const session = fake.store.createSession();
  sessionId = session.id;
  for (let i = 0; i < 40; i++) {
    fake.store.appendRow(sessionId, { role: 'user', content: `q${i} ${'ü'.repeat(rng.int(0, 200))}` });
    if (rng.next() < 0.4) {
      fake.store.appendRow(sessionId, { role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'terminal', arguments: '{"command":"ls"}' } }], finish_reason: 'tool_calls' });
      fake.store.appendRow(sessionId, { role: 'tool', content: 'x'.repeat(rng.int(0, 3000)), tool_call_id: `c${i}`, tool_name: 'terminal' });
    }
    fake.store.appendRow(sessionId, { role: 'assistant', content: `a${i} ${'🚀'.repeat(rng.int(0, 300))}`, finish_reason: 'stop' });
    fake.store.appendRow(sessionId, { role: 'session_meta' });
  }
});

afterAll(async () => {
  client.close();
  await fake.close();
});

const read = (cursor: PageCursor | null, limit: number, maxBytes: number, maxChars = 8_000) =>
  readHistoryPage(client.sessions, { sessionId, limit, maxBytes, maxChars, cursor, bindingsFor: () => noBindings });

async function walk(limit: number, maxBytes: number): Promise<TranscriptEntry[]> {
  const out: TranscriptEntry[] = [];
  let page = await read(null, limit, maxBytes);
  out.unshift(...page.entries);
  let guard = 0;
  while (page.olderCursor && guard++ < 500) {
    page = await read(decodeCursor(page.olderCursor), limit, maxBytes);
    expect(page.windowReset).toBe(false);
    expect(page.entries.length).toBeGreaterThan(0);
    expect(page.entries.length).toBeLessThanOrEqual(limit);
    expect(page.entries.length === 1 || utf8Bytes(page.entries) <= maxBytes).toBe(true);
    out.unshift(...page.entries);
  }
  return out;
}

describe('readHistoryPage', () => {
  it('reads the whole transcript at once when it fits', async () => {
    const page = await read(null, 1000, 64 * 1024 * 1024);
    expect(page.olderCursor).toBeNull();
    expect(page.entries.every((e, i, all) => i === 0 || Number(e.__openclaw.id.slice(1)) > Number(all[i - 1].__openclaw.id.slice(1)))).toBe(true);
    expect(page.entries.filter((e) => e.role === 'user')).toHaveLength(40);
  });

  it('walks back to the same entries for many limits and budgets', async () => {
    const full = (await read(null, 1000, 64 * 1024 * 1024)).entries.map((e) => e.__openclaw.id);
    const rng = new Rng(42);
    for (let i = 0; i < 12; i++) {
      const limit = rng.int(1, 60);
      const maxBytes = rng.int(200, 20_000);
      const ids = (await walk(limit, maxBytes)).map((e) => e.__openclaw.id);
      expect(ids).toEqual(full);
    }
  });

  it('gives one entry over budget rather than none', async () => {
    const page = await read(null, 100, 10);
    expect(page.entries).toHaveLength(1);
    expect(page.olderCursor).not.toBeNull();
  });

  it('keeps a cursor right while new rows are appended to the tail', async () => {
    const first = await read(null, 3, 1e9);
    fake.store.appendRow(sessionId, { role: 'user', content: 'appended later' });
    fake.store.appendRow(sessionId, { role: 'assistant', content: 'reply later', finish_reason: 'stop' });
    const before = Number(first.entries[0].__openclaw.id.slice(1));
    const next = await read(decodeCursor(first.olderCursor!), 3, 1e9);
    expect(next.windowReset).toBe(false);
    expect(Number(next.entries.at(-1)!.__openclaw.id.slice(1))).toBeLessThan(before);
  });

  it('answers a cursor of another session, or one Hermes refuses, with a fresh tail and windowReset', async () => {
    const tail = await read(null, 2, 1e9);
    const cursor = decodeCursor(tail.olderCursor!)!;
    const other = await read({ ...cursor, sid: 'someone_else' }, 2, 1e9);
    expect(other.windowReset).toBe(true);
    expect(other.entries.map((e) => e.__openclaw.id)).toEqual((await read(null, 2, 1e9)).entries.map((e) => e.__openclaw.id));
    const refused = await read({ ...cursor, hc: 'not-a-hermes-cursor' }, 2, 1e9);
    expect(refused.windowReset).toBe(true);
    const gone = await read({ ...cursor, before: 999_999 }, 2, 1e9);
    expect(gone.windowReset).toBe(true);
  });

  it('cuts long fields to maxChars', async () => {
    const page = await read(null, 200, 1e9, 20);
    const tool = page.entries.find((e) => e.role === 'toolResult' && e.__openclaw.truncated);
    expect(tool).toBeDefined();
  });
});

describe('readHistoryPage edge cases', () => {
  it('finds visible rows behind a long run of rows that are not entries', async () => {
    const session = fake.store.createSession();
    fake.store.seedTurn(session.id, 'old question', 'old answer');
    for (let i = 0; i < 400; i++) fake.store.appendRow(session.id, { role: 'session_meta' });
    const page = await readHistoryPage(client.sessions, { sessionId: session.id, limit: 5, maxBytes: 1e9, maxChars: 8_000, cursor: null, bindingsFor: () => noBindings });
    expect(page.entries.map((e) => e.role)).toEqual(['user', 'assistant']);
  });

  it('starts over with a fresh tail when the session moves to a new id between two fetches of one read', async () => {
    const row = (id: number, role = 'assistant') => ({ id, role, content: `r${id}`, finish_reason: 'stop' });
    const pages: HermesMessagesPage[] = [
      // The first fetch finds only rows that are not entries, so the read fetches again
      { sessionId: 'A', rows: [{ id: 50, role: 'session_meta' }], hasMore: true, nextCursor: 'cur-A' },
      // Meanwhile Hermes rotated the conversation: the cursor now answers from the new tip
      { sessionId: 'B', rows: [row(40)], hasMore: false, nextCursor: null },
      // The fresh tail
      { sessionId: 'B', rows: [row(60, 'user'), row(61)], hasMore: false, nextCursor: null },
    ];
    const calls: Array<string | null | undefined> = [];
    const stub = {
      messages: async (_id: string, options: { limit: number; beforeCursor?: string | null }) => {
        calls.push(options.beforeCursor);
        return pages.shift()!;
      },
    } as unknown as SessionsApi;
    const page = await readHistoryPage(stub, { sessionId: 'A', limit: 10, maxBytes: 1e9, maxChars: 8_000, cursor: null, bindingsFor: () => noBindings });
    expect(page).toMatchObject({ sessionId: 'B', windowReset: true });
    expect(page.entries.map((e) => e.__openclaw.id)).toEqual(['h60', 'h61']);
    expect(calls).toEqual([null, 'cur-A', null]);
  });
});
