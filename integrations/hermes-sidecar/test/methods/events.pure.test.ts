/**
 * Session event helpers: which head rows are new, what changed in the session list, the backoff, and
 * that the fields they read are in Hermes' real answers (test/fixtures/events-*.json, captured from
 * Hermes v1.0.0 at commit 2e0157dd on 2026-12-09).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { asMessagesPage, asSessionList, type HermesMessageRow, type HermesSession } from '../../src/hermes/types.js';
import { mapRow } from '../../src/mapping/transcript.js';
import { diffSnapshots, nextInterval, snapshotOf } from '../../src/methods/events/listChanges.js';
import { headOf, rowsAfter } from '../../src/methods/events/rows.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
const capture = (name: string) => JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as {
  provenance: { hermes_version: string; hermes_commit: string };
  response: { status: number; body: unknown };
};

const row = (id: number, role = 'assistant'): HermesMessageRow => ({ id, role, content: `row ${id}` });
const page = (ids: number[], hasMore = false) => ({ rows: ids.map((id) => row(id)), hasMore });

describe('rowsAfter', () => {
  it('hands out the rows after the cursor, oldest first, and moves the cursor to the head', () => {
    expect(rowsAfter(page([10, 11, 12, 14]), 11, 50)).toEqual({ kind: 'rows', rows: [row(12), row(14)], cursor: 14 });
    expect(rowsAfter({ rows: [row(14), row(12), row(11)], hasMore: true }, 11, 50)).toMatchObject({ kind: 'rows', rows: [row(12), row(14)] });
  });

  it('hands out nothing when the head did not move', () => {
    expect(rowsAfter(page([10, 11], true), 11, 50)).toEqual({ kind: 'rows', rows: [], cursor: 11 });
  });

  it('takes every row of a new session (cursor 0) when the page holds all of it', () => {
    expect(rowsAfter(page([3, 4]), 0, 50)).toEqual({ kind: 'rows', rows: [row(3), row(4)], cursor: 4 });
    expect(rowsAfter(page([]), 0, 50)).toEqual({ kind: 'rows', rows: [], cursor: 0 });
    expect(rowsAfter(page([3, 4], true), 0, 50)).toEqual({ kind: 'overflow', cursor: 4 });
  });

  it('reports a rewrite when the cursor row is gone (in-place compaction, rotation, undo)', () => {
    // Compaction: the active rows are new copies, and older rows exist no more in the view
    expect(rowsAfter(page([20, 21, 22]), 11, 50)).toEqual({ kind: 'rewritten', cursor: 22 });
    // Undo: the last turn's rows went, the cursor is past the head
    expect(rowsAfter(page([8, 9]), 11, 50)).toEqual({ kind: 'rewritten', cursor: 9 });
    expect(rowsAfter(page([5, 9, 12], true), 11, 50)).toEqual({ kind: 'rewritten', cursor: 12 });
    expect(rowsAfter(page([]), 11, 50)).toEqual({ kind: 'rewritten', cursor: 0 });
  });

  it('reports an overflow when more rows are new than one read may hand out', () => {
    expect(rowsAfter(page([20, 21, 22], true), 11, 50)).toEqual({ kind: 'overflow', cursor: 22 });
    expect(rowsAfter(page([11, 12, 13, 14]), 11, 2)).toEqual({ kind: 'overflow', cursor: 14 });
  });

  it('headOf is the highest id, or the fallback', () => {
    expect(headOf([row(4), row(9), row(2)])).toBe(9);
    expect(headOf([], 7)).toBe(7);
  });
});

const session = (id: string, fields: Partial<HermesSession> = {}): HermesSession => ({
  id, title: null, message_count: 2, tool_call_count: 0, last_active: 100, ended_at: null, end_reason: null, ...fields,
});
const snap = (sessions: HermesSession[]) => snapshotOf(sessions, (s) => `agent:hermes:direct:${s._lineage_root_id ?? s.id}`);

describe('diffSnapshots', () => {
  it('finds created, deleted, renamed and ended sessions', () => {
    const before = snap([session('a', { last_active: 300 }), session('b', { last_active: 200 }), session('c', { last_active: 100 })]);
    const after = snap([session('d', { last_active: 400 }), session('a', { last_active: 300, title: 'Renamed' }), session('c', { last_active: 100, ended_at: 150, end_reason: 'cli_close' })]);
    expect(diffSnapshots(before, after, { complete: true })).toEqual([
      { kind: 'deleted', key: 'agent:hermes:direct:b', rootId: 'b' },
      { kind: 'created', key: 'agent:hermes:direct:d', rootId: 'd' },
      { kind: 'patched', key: 'agent:hermes:direct:a', rootId: 'a' },
      { kind: 'patched', key: 'agent:hermes:direct:c', rootId: 'c' },
    ]);
  });

  it('tells stored rows from a turn that has only stamped its activity', () => {
    const before = snap([session('a'), session('b')]);
    const after = snap([session('a', { message_count: 3, last_active: 120 }), session('b', { last_active: 160 })]);
    expect(diffSnapshots(before, after, { complete: true })).toEqual([
      { kind: 'rows', key: 'agent:hermes:direct:a', rootId: 'a' },
      { kind: 'active', key: 'agent:hermes:direct:b', rootId: 'b' },
    ]);
    // Tool rows count in tool_call_count
    expect(diffSnapshots(before, snap([session('a', { tool_call_count: 1 }), session('b')]), { complete: true }))
      .toEqual([{ kind: 'rows', key: 'agent:hermes:direct:a', rootId: 'a' }]);
  });

  it('does not take a session that aged out of a full list for a deleted one', () => {
    const before = snap([session('new', { last_active: 300 }), session('old', { last_active: 10 })]);
    const after = snap([session('newer', { last_active: 400 }), session('new', { last_active: 300 })]);
    expect(diffSnapshots(before, after, { complete: false })).toEqual([{ kind: 'created', key: 'agent:hermes:direct:newer', rootId: 'newer' }]);
    expect(diffSnapshots(before, after, { complete: true })).toContainEqual({ kind: 'deleted', key: 'agent:hermes:direct:old', rootId: 'old' });
  });

  it('on an incomplete list, a session gone from within the window is only missing (to be asked about), and the edge is the one given', () => {
    const before = snap([session('a', { last_active: 300 }), session('b', { last_active: 100 })]);
    const after = snap([session('a', { last_active: 300 })]);
    // Without an edge, the oldest unpinned session shown (300): b may only have aged out
    expect(diffSnapshots(before, after, { complete: false })).toEqual([]);
    // The read went through sessions as old as 50: b may be gone, which only Hermes can say
    expect(diffSnapshots(before, after, { complete: false, oldestActive: 50 })).toEqual([{ kind: 'missing', key: 'agent:hermes:direct:b', rootId: 'b' }]);
    expect(diffSnapshots(before, after, { complete: false, oldestActive: 150 })).toEqual([]);
    // A complete list is its own proof
    expect(diffSnapshots(before, after, { complete: true })).toEqual([{ kind: 'deleted', key: 'agent:hermes:direct:b', rootId: 'b' }]);
  });

  it('on an incomplete list, takes a stamp equal to the edge as inconclusive, and leaves pins out of the edge', () => {
    const before = snap([session('a', { last_active: 300 }), session('b', { last_active: 200 }), session('c', { last_active: 200 })]);
    // b ties with the oldest unpinned session shown; the pin, older than every row, is no edge
    const after = snap([session('a', { last_active: 300 }), session('c', { last_active: 200 }), session('p', { last_active: 10, pinned: true })]);
    expect(diffSnapshots(before, after, { complete: false })).toEqual([{ kind: 'created', key: 'agent:hermes:direct:p', rootId: 'p' }]);
    expect(diffSnapshots(before, after, { complete: false, oldestActive: 200 })).toEqual([{ kind: 'created', key: 'agent:hermes:direct:p', rootId: 'p' }]);
    // When the directory already verified the list is complete (< LISTED_SESSIONS), trust complete: true even with pins
    expect(diffSnapshots(before, after, { complete: true, oldestActive: 200 })).toEqual([
      { kind: 'deleted', key: 'agent:hermes:direct:b', rootId: 'b' },
      { kind: 'created', key: 'agent:hermes:direct:p', rootId: 'p' },
    ]);
  });

  it('on an incomplete list, marks missing pinned sessions and sessions when only pins remain as missing', () => {
    const before = snap([
      session('pin-old', { last_active: 10, pinned: true }),
      session('u1', { last_active: 300 }),
      session('pin-keep', { last_active: 20, pinned: true }),
    ]);
    // pin-old disappeared even though its lastActive <= edge (300)
    expect(diffSnapshots(before, snap([session('u1', { last_active: 300 }), session('pin-keep', { last_active: 20, pinned: true })]), { complete: false })).toEqual([
      { kind: 'missing', key: 'agent:hermes:direct:pin-old', rootId: 'pin-old' },
    ]);
    // Only pin-keep remains so edge is Infinity: both pin-old and u1 must be emitted as missing
    expect(diffSnapshots(before, snap([session('pin-keep', { last_active: 20, pinned: true })]), { complete: false })).toEqual([
      { kind: 'missing', key: 'agent:hermes:direct:pin-old', rootId: 'pin-old' },
      { kind: 'missing', key: 'agent:hermes:direct:u1', rootId: 'u1' },
    ]);
  });

  it('takes an empty list for everything gone only when it is complete', () => {
    const before = snap([session('a'), session('b')]);
    expect(diffSnapshots(before, snap([]), { complete: false })).toEqual([]);
    expect(diffSnapshots(before, snap([]), { complete: true }).map((c) => c.kind)).toEqual(['deleted', 'deleted']);
  });

  it('follows a compression rotation by lineage root, as one patched session', () => {
    const before = snap([session('root')]);
    const after = snap([session('tip', { _lineage_root_id: 'root' })]);
    expect(diffSnapshots(before, after, { complete: true })).toEqual([{ kind: 'patched', key: 'agent:hermes:direct:root', rootId: 'root' }]);
  });

  it('leaves out a session that cannot be named', () => {
    expect(snapshotOf([session('a'), session('b')], (s) => (s.id === 'a' ? null : s.id)).size).toBe(1);
  });
});

describe('nextInterval', () => {
  it('doubles while nothing changes, up to the cap, and goes back to the base after a change', () => {
    let interval = 2_000;
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) {
      interval = nextInterval(interval, 2_000, 16_000, false);
      seen.push(interval);
    }
    expect(seen).toEqual([4_000, 8_000, 16_000, 16_000, 16_000]);
    expect(nextInterval(interval, 2_000, 16_000, true)).toBe(2_000);
  });
});

describe('the fields read, in Hermes\' real answers', () => {
  it('a session list row carries the change fields, for API, CLI (local-…) and cron sessions', () => {
    for (const name of ['events-sessions-list-with-cli.json', 'events-sessions-source-cron.json']) {
      const file = capture(name);
      expect(file.provenance).toMatchObject({ hermes_version: '1.0.0', hermes_commit: '2e0157dd930767521e3f9ed1a7f61a7b59a0576d' });
      const { sessions } = asSessionList(file.response.body);
      expect(sessions.length).toBeGreaterThan(0);
      for (const s of sessions) {
        expect(typeof s.message_count).toBe('number');
        expect(typeof s.tool_call_count).toBe('number');
        expect(typeof s.last_active).toBe('number');
        expect('title' in s && 'ended_at' in s && 'end_reason' in s).toBe(true);
      }
      expect(snap(sessions).size).toBe(sessions.length);
    }
    const sources = asSessionList(capture('events-sessions-list-with-cli.json').response.body).sessions.map((s) => s.source);
    expect(sources).toContain('local');
    expect(asSessionList(capture('events-sessions-source-cron.json').response.body).sessions[0].source).toBe('cron');
  });

  it('a CLI turn\'s rows map to the user and assistant entries session.message carries', () => {
    const body = capture('events-cli-session-messages.json').response.body;
    const read = asMessagesPage(body, 'requested');
    expect(read.sessionId).toMatch(/^local-[0-9a-f]{64}$/);
    const outcome = rowsAfter(read, 0, 99);
    expect(outcome.kind).toBe('rows');
    const entries = (outcome as { rows: HermesMessageRow[] }).rows.map((r) => mapRow(r, { maxChars: 8_000 }));
    expect(entries.map((e) => e?.role)).toEqual(['user', 'assistant']);
    expect(entries[0]).toMatchObject({ content: [{ type: 'text', text: 'Reply with the single word: cli-one' }], __openclaw: { id: 'h134' } });
    expect(entries[0]?.idempotencyKey).toBeUndefined();
    expect(entries[1]?.__openclaw.runId).toBeUndefined();
  });
});
