import { afterEach, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from '../helpers/harness.js';

describe('sidecar smoke', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.close();
  });

  it('connects, sends a turn and reads it back', async () => {
    h = await startHarness();
    const c = await h.client();
    expect((c.hello?.features as { methods: string[] }).methods).toContain('chat.send');
    const ack = await c.request('chat.send', { sessionKey: 'agent:hermes:main', message: 'hello', idempotencyKey: 'k1' });
    expect(ack).toEqual({ runId: 'k1', status: 'started' });
    await c.waitForRunEnd('k1');
    expect(c.runKinds('k1')).toEqual([
      'agent:lifecycle:start', 'chat:status', 'chat:delta', 'chat:delta', 'agent:lifecycle:end', 'chat:final', 'sessions.changed',
    ]);
    const history = await c.request('chat.history', { sessionKey: 'agent:hermes:main', limit: 10 }) as { messages: Array<Record<string, unknown>> };
    expect(history.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });
});
