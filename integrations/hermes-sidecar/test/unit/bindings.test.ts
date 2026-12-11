import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bindingsFor, bindPrompts, digestText, recordRunRows } from '../../src/core/bindings.js';
import type { HermesMessageRow } from '../../src/hermes/types.js';
import { silentLogger } from '../../src/log.js';
import { SidecarState, type SendRecord } from '../../src/state/store.js';
import { makeTempDir, removeDir } from '../helpers/harness.js';

const KEY = 'agent:hermes:main';
let dir: string;
let state: SidecarState;

beforeEach(async () => {
  dir = await makeTempDir('bindings');
  state = await SidecarState.open(dir, { log: silentLogger });
  state.putSession({ key: KEY, sessionId: 's', lineageRootId: 's', hermesSessionKey: null, createdBySidecar: true, lastBoundRowId: 0, updatedAt: 0 });
});
afterEach(async () => {
  await state.close();
  await removeDir(dir);
});

function send(key: string, text: string, overrides: Partial<SendRecord> = {}): SendRecord {
  const record: SendRecord = {
    key, sessionKey: KEY, sessionId: 's', hermesRunId: `run_${key}`, textDigest: digestText(text), pendingText: null,
    status: 'running', createdAt: Date.now(), endedAt: null, userRowId: null, lastRowId: null, terminalRowId: null, ...overrides,
  };
  state.putSend(record);
  return record;
}

const row = (id: number, role: string, content: unknown = '', extra: Partial<HermesMessageRow> = {}): HermesMessageRow => ({ id, role, content, ...extra });

describe('bindPrompts', () => {
  it('binds each posted send to the first new user row with its text, in order', () => {
    send('a', 'same words', { createdAt: 1 });
    send('b', 'same words', { createdAt: 2 });
    send('queued', 'same words', { createdAt: 3, hermesRunId: null, status: 'queued' });
    bindPrompts(state, KEY, [row(1, 'user', 'other'), row(2, 'user', 'same words'), row(3, 'assistant', 'x'), row(4, 'user', 'same words')]);
    expect(state.send('a')?.userRowId).toBe(2);
    expect(state.send('b')?.userRowId).toBe(4);
    expect(state.send('queued')?.userRowId).toBeNull();
    expect(state.session(KEY)?.lastBoundRowId).toBe(4);
    // Rows at or below the last bound row are never taken again
    send('c', 'same words', { createdAt: 4 });
    bindPrompts(state, KEY, [row(2, 'user', 'same words'), row(4, 'user', 'same words')]);
    expect(state.send('c')?.userRowId).toBeNull();
  });
});

describe('recordRunRows', () => {
  it('records the span of a run and the reply that ended it', () => {
    const record = send('k', 'go', { status: 'completed' });
    const reply = recordRunRows(state, record, [
      row(1, 'user', 'earlier'), row(2, 'assistant', 'earlier reply'),
      row(3, 'user', 'go'), row(4, 'assistant', '', { tool_calls: [{ id: 'c' }] }), row(5, 'tool', '{}'), row(6, 'assistant', 'done'), row(7, 'session_meta'),
    ]);
    expect(reply?.id).toBe(6);
    expect(state.send('k')).toMatchObject({ userRowId: 3, lastRowId: 7, terminalRowId: 6 });
    expect(state.session(KEY)?.lastBoundRowId).toBe(7);
  });

  it('has no reply for a run cut off in a tool call, nor for a failed one', () => {
    const cut = send('cut', 'go', { status: 'cancelled' });
    expect(recordRunRows(state, cut, [row(1, 'user', 'go'), row(2, 'assistant', 'Let me look.', { tool_calls: [{ id: 'c' }] }), row(3, 'tool', '{}')])).toBeNull();
    expect(state.send('cut')).toMatchObject({ userRowId: 1, lastRowId: 3, terminalRowId: null });
    const failed = send('failed', 'again', { status: 'failed' });
    expect(recordRunRows(state, failed, [row(4, 'user', 'again'), row(5, 'assistant', 'partial')])).toBeNull();
  });

  it('keeps a steer inside the run it was sent into', () => {
    const record = send('k', 'go', { status: 'completed' });
    const reply = recordRunRows(state, record, [
      row(93, 'user', 'go'), row(94, 'assistant', '', { tool_calls: [{ id: 'c' }] }), row(95, 'tool', '{}'),
      row(96, 'user', '[OUT-OF-BAND USER MESSAGE] also say why', { display_kind: 'steer' }), row(97, 'assistant', 'done, because'),
    ]);
    expect(reply?.id).toBe(97);
    expect(state.send('k')).toMatchObject({ userRowId: 93, lastRowId: 97, terminalRowId: 97 });
  });

  it('never binds a later turn\'s prompt when its own prompt is not in the rows read', () => {
    // A's prompt fell out of the tail read: the first prompt in it is B's, with other words
    state.putSession({ key: KEY, sessionId: 's', lineageRootId: 's', hermesSessionKey: null, createdBySidecar: true, lastBoundRowId: 100, updatedAt: 0 });
    const a = send('a', 'first prompt', { status: 'completed', floorRowId: 100 });
    send('b', 'second prompt', { status: 'running', floorRowId: 140, createdAt: Date.now() + 1 });
    expect(recordRunRows(state, a, [row(150, 'user', 'second prompt'), row(151, 'assistant', 'b reply')], { complete: false })).toBeNull();
    expect(state.send('a')).toMatchObject({ userRowId: null, terminalRowId: null });
  });

  it('keeps what a run bound when a later read holds only the next turn', () => {
    const a = send('a', 'first', { status: 'completed', floorRowId: 9, userRowId: 10, lastRowId: 12, terminalRowId: 12 });
    send('b', 'second', { status: 'running', floorRowId: 12, createdAt: Date.now() + 1 });
    expect(recordRunRows(state, a, [row(13, 'user', 'second'), row(14, 'assistant', 'b reply')], { complete: false })).toBeNull();
    expect(state.send('a')).toMatchObject({ userRowId: 10, lastRowId: 12, terminalRowId: 12 });
  });

  it('binds no prompt it cannot tell apart from another send\'s, from a read that does not reach their floors', () => {
    // A's first POST got no answer, so A keeps its floor (0); B came later with the same words and
    // stayed unbound (its reads failed); A, sent again, is reserved after B
    send('b', 'alpha', { createdAt: 2, floorRowId: 2, status: 'completed' });
    const a = send('a', 'alpha', { createdAt: 3, floorRowId: 0, status: 'completed', postAttempted: true });
    const all = [row(1, 'user', 'warm'), row(2, 'assistant', 'warm reply'), row(3, 'user', 'alpha'), row(4, 'assistant', 'reply for b')];
    for (let id = 5; id < 110; id++) all.push(row(id, 'session_meta'));
    all.push(row(110, 'user', 'alpha'), row(111, 'assistant', 'reply for a'));
    // The read after A's run holds the newest 100 rows only: B's prompt is not in it
    const tail = all.slice(-100);
    expect(recordRunRows(state, a, tail, { complete: false })).toBeNull();
    expect(state.send('a')?.userRowId).toBeNull();
    expect(state.send('b')?.userRowId).toBeNull();
    // A read that reaches the start binds each to its own
    bindPrompts(state, KEY, all, { complete: true });
    expect(state.send('b')?.userRowId).toBe(3);
    expect(state.send('a')?.userRowId).toBe(110);
  });

  it('does not hold back a prompt for a send that never reached Hermes', () => {
    // B was queued, kept its floor, and failed before its POST: it cannot own any row
    send('b', 'alpha', { createdAt: 2, floorRowId: 2, status: 'failed', hermesRunId: null, postAttempted: true });
    const a = send('a', 'alpha', { createdAt: 3, floorRowId: 2, status: 'completed' });
    const rows = [];
    for (let id = 10; id < 109; id++) rows.push(row(id, 'session_meta'));
    rows.push(row(110, 'user', 'alpha'), row(111, 'assistant', 'reply for a'));
    expect(recordRunRows(state, a, rows, { complete: false })?.id).toBe(111);
    expect(state.send('a')?.userRowId).toBe(110);
  });

  it('falls back to the first new user row when the text does not match (Hermes rewrote it)', () => {
    const record = send('k', 'what was sent', { status: 'completed', floorRowId: 9 });
    // The read reaches back to the floor (row 9), so the first prompt after it is this send's
    recordRunRows(state, record, [row(9, 'session_meta'), row(10, 'user', 'what Hermes stored'), row(11, 'assistant', 'ok')]);
    expect(state.send('k')).toMatchObject({ userRowId: 10, terminalRowId: 11 });
  });
});

describe('bindingsFor', () => {
  it('maps a row to the send whose span holds it', () => {
    send('done', 'x', { status: 'completed', userRowId: 3, lastRowId: 7, terminalRowId: 6 });
    send('going', 'y', { status: 'running', userRowId: 10 });
    const bind = bindingsFor(state, KEY);
    expect(bind(2)).toBeNull();
    expect(bind(3)).toEqual({ promptOf: 'done', runId: 'done' });
    expect(bind(4)).toEqual({ runId: 'done' });
    expect(bind(6)).toEqual({ runId: 'done', terminal: true });
    expect(bind(8)).toBeNull();
    expect(bind(10)).toEqual({ promptOf: 'going', runId: 'going' });
    expect(bind(15)).toEqual({ runId: 'going' });
    expect(bindingsFor(state, 'agent:hermes:other')(3)).toBeNull();
  });
});
