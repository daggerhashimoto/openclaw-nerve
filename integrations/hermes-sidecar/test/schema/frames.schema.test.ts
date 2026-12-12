/**
 * Every frame the sidecar sends, on every path the chat core has (tool turns, queueing, aborts,
 * failures, refusals, unknown methods, cursors, message reads, ticks, shutdown), validated against
 * @openclaw/gateway-protocol 2026.12.2 (the vendored subset; see test/helpers/schema.ts for the one
 * documented exception). The conformance suite validates a session of Nerve's own client too.
 */
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { makeTempDir, removeDir, startHarness, type Harness } from '../helpers/harness.js';
import { readFrameLog, validateFrames } from '../helpers/schema.js';

const MAIN = 'agent:hermes:main';
let dir = '';
let h: Harness | null = null;

afterAll(async () => {
  try {
    await h?.close();
  } finally {
    if (dir) await removeDir(dir);
  }
});

describe('frames against the published schema', () => {
  it('validates every outbound frame of a busy session, and every inbound request this client sent', async () => {
    dir = await makeTempDir('schema');
    const log = path.join(dir, 'frames.jsonl');
    h = await startHarness({
      env: { HERMES_SIDECAR_FRAME_LOG: log },
      // This check needs a real tick, but the same clock also terminates a client
      // that misses a pong. Leave headroom for scheduling on a busy runner.
      sidecar: { policy: { tickIntervalMs: 500 } },
      seed: (fake) => {
        const session = fake.store.createSession({ id: 'seeded', title: 'Seeded' });
        for (let i = 0; i < 5; i++) fake.store.seedTurn(session.id, `q${i}`, `a${i} ${'é'.repeat(100)}`);
      },
    });
    const c = await h.client();
    const s = h.fake.store;
    s.scripts.push([{ reasoning: 'hmm' }, { tool: 'terminal', preview: 'ls', result: 'a b' }, { interim: 'still going' }, { delta: 'done' }, { complete: 'done' }]);
    s.scripts.push([{ hang: true }]);
    s.scripts.push([{ fail: 'nope' }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'tool turn', idempotencyKey: 's1' });
    await c.waitForRunEnd('s1');
    await c.request('chat.send', { sessionKey: MAIN, message: 'long', idempotencyKey: 's2' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'queued', idempotencyKey: 's3' });
    await c.request('chat.send', { sessionKey: MAIN, message: 'queued too', idempotencyKey: 's4' });
    await c.waitFor(() => c.runKinds('s2').includes('chat:status'));
    await c.request('chat.history', { sessionKey: MAIN, limit: 10 });
    await c.request('chat.abort', { sessionKey: MAIN, runId: 's4' });
    await c.request('chat.abort', { sessionKey: MAIN, runId: 's2' });
    await c.waitForRunEnd('s3');
    await c.request('chat.send', { sessionKey: MAIN, message: 'dup', idempotencyKey: 's1' });
    await c.request('sessions.list', { limit: 50 });
    await c.request('sessions.list', { spawnedBy: MAIN });
    await c.request('agents.list', {});
    const tail = await c.request('chat.history', { sessionKey: 'agent:hermes:direct:seeded', limit: 3, maxBytes: 1024 }) as { olderCursor: string; messages: Array<{ __openclaw: { id: string } }> };
    await c.request('chat.history', { sessionKey: 'agent:hermes:direct:seeded', limit: 3, cursor: tail.olderCursor });
    await c.request('chat.message.get', { sessionKey: 'agent:hermes:direct:seeded', messageId: tail.messages[0].__openclaw.id });
    await c.request('chat.message.get', { sessionKey: 'agent:hermes:direct:seeded', messageId: 'h99999' });
    // Methods v1 leaves out (manifest `v1-out`) and one no gateway has
    for (const method of ['agents.create', 'talk.catalog', 'no.such.method']) {
      await expect(c.request(method, {})).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: `unknown method: ${method}` });
    }
    await c.request('chat.send', { sessionKey: MAIN, message: 'x', idempotencyKey: 'bad', attachments: [{}] }).catch(() => {});
    await c.waitFor(() => c.events.some((e) => e.event === 'tick'));
    await h.client({ token: 'wrong-token-0123456789' }).catch(() => {});
    await h.sidecar.close();

    const frames = readFrameLog(log);
    const report = validateFrames(frames);
    expect(report.failures).toEqual([]);
    for (const check of ['frame:out', 'frame:in', 'result:connect', 'result:agents.list', 'result:chat.message.get', 'event:chat', 'event:tick', 'event:shutdown', 'params:chat.send', 'params:chat.history', 'params:chat.abort', 'params:sessions.list', 'params:connect']) {
      expect(report.tally[check]?.ok, check).toBeGreaterThan(0);
    }
    // The one exception: agent events carry sessionKey/agentId, which Nerve needs and the schema omits
    expect(report.agentSessionKeyOnly).toBe(report.tally['event:agent (without sessionKey/agentId)'].ok);
    expect(report.agentSessionKeyOnly).toBeGreaterThan(5);
    const errors = frames.filter((f) => f.dir === 'out' && f.frame.type === 'res' && f.frame.ok === false);
    expect(errors.length).toBeGreaterThanOrEqual(5);

  });
});
