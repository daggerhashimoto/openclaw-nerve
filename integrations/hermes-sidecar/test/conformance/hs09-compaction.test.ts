/**
 * HS-09: compaction and rotation under the sidecar, at the protocol level (the captures' Surprises
 * 22 to 24). Nerve's view of the same cases is in hs09-chat-view.conformance.test.ts.
 *
 * - Hermes v1.0.0 compacts in place by default: same session id, the active rows written again
 *   under new ids (hermes_cli/config_defaults.py:668-672).
 * - With `compression.in_place: false` one turn can rotate the session twice, and `GET /v1/runs/{id}`
 *   keeps reporting the root id while the rows land in the tip (Surprises 23, 24).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { decodeCursor } from '../../src/mapping/paging.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const KEY = 'agent:hermes:direct:compacting';
let h: Harness | null = null;

afterEach(async () => {
  await h?.close();
  h = null;
});

interface Page { messages: Array<{ __openclaw: { id: string; runId?: string; runTerminal?: boolean }; role: string }>; olderCursor?: string; windowReset?: boolean; hasMore?: boolean; sessionId?: string }

describe('in-place compaction under a cursor', () => {
  it('answers a cursor that names a row the compaction archived with a fresh tail and windowReset', async () => {
    h = await startHarness({ seed: (fake) => {
      fake.store.createSession({ id: 'compacting' });
      for (let i = 0; i < 30; i++) fake.store.seedTurn('compacting', `q${i}`, `a${i}`);
    } });
    const c = await h.client();
    const tail = await c.request('chat.history', { sessionKey: KEY, limit: 10 }) as Page;
    expect(decodeCursor(tail.olderCursor!)?.before).not.toBeNull();
    h.fake.store.compactInPlace('compacting');
    const after = await c.request('chat.history', { sessionKey: KEY, limit: 10, cursor: tail.olderCursor }) as Page;
    expect(after.windowReset).toBe(true);
    expect(after.messages.length).toBe(10);
    expect(after.messages.some((m) => tail.messages.some((t) => t.__openclaw.id === m.__openclaw.id))).toBe(false);
  });

  /** A conversation whose tail read walks Hermes pages of rows Nerve does not see, so its cursor ends at a Hermes page boundary. */
  async function boundaryCursor(): Promise<{ c: Awaited<ReturnType<Harness['client']>>; tail: Page }> {
    h = await startHarness({ seed: (fake) => {
      fake.store.createSession({ id: 'compacting' });
      for (let i = 0; i < 20; i++) fake.store.seedTurn('compacting', `old q${i}`, `old a${i}`);
      for (let i = 0; i < 400; i++) fake.store.appendRow('compacting', { role: 'session_meta' });
      fake.store.seedTurn('compacting', 'new q1', 'new a1');
      fake.store.seedTurn('compacting', 'new q2', 'new a2');
    } });
    const c = await h.client();
    const tail = await c.request('chat.history', { sessionKey: KEY, limit: 10 }) as Page;
    return { c, tail };
  }

  it('makes a cursor that stops at a Hermes page edge name the oldest row it walked', async () => {
    const { tail } = await boundaryCursor();
    expect(tail.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    const cursor = decodeCursor(tail.olderCursor!)!;
    // A row at or above the oldest entry handed out (hidden rows walked past count too)
    expect(cursor.before).not.toBeNull();
    expect(cursor.before!).toBeLessThanOrEqual(Number(tail.messages[0].__openclaw.id.slice(1)));
  });

  it('follows that cursor to the older turns while the conversation is unchanged', async () => {
    const { c, tail } = await boundaryCursor();
    const older = await c.request('chat.history', { sessionKey: KEY, limit: 10, cursor: tail.olderCursor }) as Page;
    expect(older.windowReset).toBeUndefined();
    expect(older.messages).toHaveLength(10);
    expect(older.messages.some((m) => tail.messages.some((t) => t.__openclaw.id === m.__openclaw.id))).toBe(false);
  });

  it('answers that cursor with a fresh tail and windowReset after a compaction', async () => {
    const { c, tail } = await boundaryCursor();
    h!.fake.store.compactInPlace('compacting');
    const after = await c.request('chat.history', { sessionKey: KEY, limit: 10, cursor: tail.olderCursor }) as Page;
    expect(after.windowReset).toBe(true);
    expect(after.messages).toHaveLength(10);
    expect(after.messages.some((m) => tail.messages.some((t) => t.__openclaw.id === m.__openclaw.id))).toBe(false);
  });
});

describe('rotation during a run', () => {
  it('follows two rotations in one turn: the run\'s rows are read from the tip and bound to the send', async () => {
    h = await startHarness({ seed: (fake) => {
      fake.store.createSession({ id: 'compacting' });
      fake.store.seedTurn('compacting', 'before', 'before');
    } });
    const c = await h.client();
    h.fake.store.scripts.push([{ delta: 'thinking ' }, { gate: 'rotate' }, { tool: 'terminal', preview: 'ls', args: { command: 'ls' }, result: 'x' }, { complete: 'after two rotations' }]);
    await c.request('chat.send', { sessionKey: KEY, message: 'rotate me', idempotencyKey: 'rot-1' });
    await c.waitFor(() => c.runKinds('rot-1').includes('chat:delta'));
    // `compression.in_place: false`, twice in one turn (Surprise 23); the run keeps its root id (Surprise 24)
    h.fake.store.rotate('compacting');
    const tip = h.fake.store.rotate('compacting');
    h.fake.store.openGate('rotate');
    await c.waitForRunEnd('rot-1');
    const final = c.streamEvents('rot-1').find((f) => f.event === 'chat' && (f.payload as { state: string }).state === 'final')!;
    expect(JSON.stringify(final.payload)).toContain('after two rotations');
    const read = await c.request('chat.history', { sessionKey: KEY, limit: 20 }) as Page;
    expect(read.sessionId).toBe(tip.id);
    const reply = read.messages.at(-1)!;
    expect(reply.__openclaw).toMatchObject({ runId: 'rot-1', runTerminal: true });
    expect(h.sidecar.ctx.state.session(KEY)?.sessionId).toBe(tip.id);
    // The next send goes to the tip
    await c.request('chat.send', { sessionKey: KEY, message: 'next', idempotencyKey: 'rot-2' });
    await c.waitForRunEnd('rot-2');
    const posted = h.fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/runs').at(-1)!;
    expect((posted.body as { session_id?: string }).session_id).toBe(tip.id);
  });
});
