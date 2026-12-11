/**
 * sessions.list and agents.list against a fake Hermes that already holds sessions.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

type Row = Record<string, unknown> & { key: string; sessionId?: string; hasActiveRun: boolean };
type List = { ts: number; count: number; sessions: Row[] };

describe('sessions.list', () => {
  it('lists the main conversation first and every Hermes session under a stable direct key', async () => {
    h = await startHarness({
      seed: (fake) => {
        const desktop = fake.store.createSession({ id: '20251201_desktop_chat', title: 'From Hermes Desktop', source: 'desktop', lastActive: 1_796_000_000 });
        fake.store.seedTurn(desktop.id, 'hi from desktop', 'hello');
        const odd = fake.store.createSession({ id: 'weird id/with:chars', title: null, lastActive: 1_795_000_000 });
        fake.store.seedTurn(odd.id, 'odd', 'yes');
        // A turn stamps the session with now: set the order the test means after seeding
        desktop.lastActive = 1_796_000_000;
        odd.lastActive = 1_795_000_000;
        fake.store.createSession({ id: 'hidden_one' }).hidden = true;
      },
    });
    const c = await h.client();
    const list = await c.request('sessions.list', { limit: 200 }) as List;
    expect(list.sessions.map((s) => s.key)).toEqual([
      'agent:hermes:main',
      'agent:hermes:direct:20251201_desktop_chat',
      expect.stringMatching(/^agent:hermes:direct:h~[0-9a-f]{24}$/),
    ]);
    expect(list.count).toBe(3);
    const [main, desktop, odd] = list.sessions;
    expect(main).toMatchObject({ agentId: 'hermes', kind: 'direct', displayName: 'Hermes', hasActiveRun: false });
    expect(main.sessionId).toBeUndefined();
    const lastActive = h.fake.store.sessions.get('20251201_desktop_chat')!.lastActive;
    expect(desktop).toMatchObject({ sessionId: '20251201_desktop_chat', displayName: 'From Hermes Desktop', channel: 'desktop', updatedAt: Math.round(lastActive * 1000) });
    expect(odd.sessionId).toBe('weird id/with:chars');
    // Stable: the same keys again, and the odd id's history reads through the map
    const again = await c.request('sessions.list', {}) as List;
    expect(again.sessions.map((s) => s.key)).toEqual(list.sessions.map((s) => s.key));
    const history = await c.request('chat.history', { sessionKey: odd.key }) as { messages: Array<{ role: string }>; sessionId: string };
    expect(history.sessionId).toBe('weird id/with:chars');
    expect(history.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    // ...and the id went to Hermes percent-encoded
    expect(h.fake.requests.some((r) => r.rawPath === '/api/sessions/weird%20id%2Fwith%3Achars/messages')).toBe(true);
    // No subagent tree in v1, and another agent has nothing here
    expect(await c.request('sessions.list', { spawnedBy: 'agent:hermes:main' })).toMatchObject({ count: 0, sessions: [] });
    expect(await c.request('sessions.list', { agentId: 'main' })).toMatchObject({ count: 0, sessions: [] });
  });

  it('puts the main conversation\'s Hermes session on the main row once it exists, and marks it running', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ delay: 150 }, { complete: 'ok' }]);
    await c.request('chat.send', { sessionKey: 'agent:hermes:main', message: 'start', idempotencyKey: 'list-1' });
    const during = await c.request('sessions.list', {}) as List;
    expect(during.sessions).toHaveLength(1);
    expect(during.sessions[0]).toMatchObject({ key: 'agent:hermes:main', hasActiveRun: true, status: 'running', sessionId: expect.any(String) });
    await c.waitForRunEnd('list-1');
    const after = await c.request('sessions.list', {}) as List;
    expect(after.sessions[0]).toMatchObject({ hasActiveRun: false });
    expect(after.sessions[0].status).toBeUndefined();
  });

  it('finds a plain direct key again after the state is lost', async () => {
    h = await startHarness({ seed: (fake) => fake.store.seedTurn(fake.store.createSession({ id: 'kept_session' }).id, 'q', 'a') });
    const c = await h.client();
    // Never listed, so never mapped: resolved from the key itself
    const read = await c.request('chat.history', { sessionKey: 'agent:hermes:direct:kept_session' }) as { sessionId: string; messages: unknown[] };
    expect(read.sessionId).toBe('kept_session');
    expect(read.messages).toHaveLength(2);
    expect(await c.request('chat.history', { sessionKey: 'agent:hermes:direct:not_there' })).toMatchObject({ messages: [], hasMore: false });
  });
});

describe('a session row\'s token counts', () => {
  it('carry input and output, and no totalTokens: Nerve reads that as how full the context is', async () => {
    h = await startHarness({
      seed: (fake) => {
        const session = fake.store.createSession({ id: 'counted' });
        session.inputTokens = 1_200;
        session.outputTokens = 300;
      },
    });
    const c = await h.client();
    const list = await c.request('sessions.list', {}) as { sessions: Array<Record<string, unknown>> };
    const row = list.sessions.find((s) => s.key === 'agent:hermes:direct:counted')!;
    expect(row).toMatchObject({ inputTokens: 1_200, outputTokens: 300 });
    expect(row).not.toHaveProperty('totalTokens');
  });
});

describe('agents.list', () => {
  it('answers with the one agent this sidecar fronts', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AGENT_ID: 'nous' } });
    const c = await h.client();
    // What session keys depend on; the agent's name and identity are the roster's (HS-02) to fill
    const answer = await c.request('agents.list', {}) as { defaultId: string; mainKey: string; agents: Array<{ id: string }> };
    expect(answer).toMatchObject({ defaultId: 'nous', mainKey: 'main' });
    expect(answer.agents.map((agent) => agent.id)).toEqual(['nous']);
  });
});
