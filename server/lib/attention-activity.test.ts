/** Tests for the hourly agent activity counts behind the Attention facade. */
import { describe, it, expect } from 'vitest';
import { createAttentionActivity, HOUR_MS, parseTimestamp } from './attention-activity.js';

const START = 1_795_000_000_000;
const NOW = START + 10 * HOUR_MS;

type Entry = { timestamp: unknown; role: string; content?: string };
interface FakeSession { key: string; updatedAt?: number; lastActivityAt?: number; sessionKey?: string }

function entry(offsetMs: number, role = 'assistant'): Entry {
  return { timestamp: START + offsetMs, role, content: 'SECRET TEXT' };
}

function setup(
  sessions: FakeSession[],
  logs: Record<string, Entry[] | Error | (() => Promise<{ logs: Entry[] }>)>,
  opts: { logLimit?: number } = {},
) {
  const calls: Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
  const state = { sessions };
  const rpc = async (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
    calls.push({ method, params, timeoutMs });
    if (method === 'sessions.list') return { sessions: state.sessions };
    if (method === 'sessions.usage.logs') {
      const answer = logs[params.key as string];
      if (answer instanceof Error) throw answer;
      if (typeof answer === 'function') return answer();
      return { logs: answer ?? [] };
    }
    throw new Error('unexpected');
  };
  const service = createAttentionActivity({ rpc, now: () => NOW, ...opts });
  const logCalls = () => calls.filter((c) => c.method === 'sessions.usage.logs');
  return { service, calls, logCalls, state };
}

const active = (key: string, at = START + HOUR_MS): FakeSession => ({ key, updatedAt: at, lastActivityAt: at });

describe('attention activity', () => {
  it('buckets agent work by hour from start and ignores everything outside the day', async () => {
    const { service } = setup([active('agent:main:main')], {
      'agent:main:main': [
        entry(-1, 'assistant'),
        entry(0),
        entry(59 * 60_000, 'tool'),
        entry(HOUR_MS, 'toolResult'),
        entry(HOUR_MS + 5, 'user'),
        entry(HOUR_MS + 6, 'system'),
        entry(24 * HOUR_MS),
        entry(24 * HOUR_MS - 1),
      ],
    });
    const { agents } = await service.get(START);
    expect(agents).toHaveLength(1);
    expect(agents[0].agentId).toBe('main');
    expect(agents[0].hours).toHaveLength(24);
    expect(agents[0].hours[0]).toBe(2);
    expect(agents[0].hours[1]).toBe(1);
    expect(agents[0].hours[23]).toBe(1);
    expect(agents[0].hours.reduce((a, b) => a + b, 0)).toBe(4);
    expect(agents[0].coveredFrom).toBeNull();
  });

  it('reads the key from sessionKey or key, and ms, second and ISO timestamps', async () => {
    const { service } = setup(
      [{ sessionKey: 'agent:main:a', updatedAt: START + 1 }, { key: 'agent:main:b', updatedAt: START + 1 }, active('agent:main:c')],
      {
        'agent:main:a': [{ timestamp: Math.floor((START + 5) / 1000), role: 'assistant' }],
        'agent:main:b': [{ timestamp: new Date(START + 2 * HOUR_MS).toISOString(), role: 'assistant' }],
        'agent:main:c': [{ timestamp: 'garbage', role: 'assistant' }, { role: 'assistant' } as Entry],
      },
    );
    const { agents } = await service.get(START);
    expect(agents[0].hours[0]).toBe(1);
    expect(agents[0].hours[2]).toBe(1);
    expect(agents[0].hours.reduce((a, b) => a + b, 0)).toBe(2);
    expect(parseTimestamp('1795000000000')).toBe(START);
  });

  it('merges subagents into their agent and keeps agents apart, sorted by id', async () => {
    const { service } = setup(
      [active('agent:zed:main'), active('agent:linus:main'), active('agent:linus:subagent:abc')],
      {
        'agent:zed:main': [entry(0)],
        'agent:linus:main': [entry(0), entry(10)],
        'agent:linus:subagent:abc': [entry(20), entry(HOUR_MS)],
      },
    );
    const { agents } = await service.get(START);
    expect(agents.map((a) => a.agentId)).toEqual(['linus', 'zed']);
    expect(agents[0].hours[0]).toBe(3);
    expect(agents[0].hours[1]).toBe(1);
    expect(agents[1].hours[0]).toBe(1);
  });

  it('skips cron and model-run sessions without asking for their logs', async () => {
    const { service, logCalls } = setup(
      [active('agent:main:main'), active('agent:main:cron:1'), active('agent:main:explicit:model-run-1')],
      { 'agent:main:main': [entry(0)] },
    );
    const { agents } = await service.get(START);
    expect(agents).toHaveLength(1);
    expect(logCalls().map((c) => c.params.key)).toEqual(['agent:main:main']);
  });

  it('skips sessions with no activity since start, using the later of lastActivityAt and updatedAt', async () => {
    const { service, logCalls } = setup(
      [
        { key: 'agent:main:old', updatedAt: START - 1, lastActivityAt: START - 5 },
        { key: 'agent:main:none' },
        { key: 'agent:main:edge', updatedAt: START },
        { key: 'agent:main:upd', updatedAt: START + 5, lastActivityAt: START - 5 },
      ],
      {},
    );
    await service.get(START);
    expect(logCalls().map((c) => c.params.key).sort()).toEqual(['agent:main:edge', 'agent:main:upd']);
  });

  it('asks for 1000 entries with a 15s timeout', async () => {
    const { service, logCalls } = setup([active('agent:main:main')], {});
    await service.get(START);
    expect(logCalls()[0].params).toEqual({ key: 'agent:main:main', limit: 1000 });
    expect(logCalls()[0].timeoutMs).toBe(15_000);
  });

  describe('coveredFrom', () => {
    const full = (firstOffset: number): Entry[] =>
      Array.from({ length: 1000 }, (_, i) => entry(firstOffset + i));

    it('is the oldest returned entry when a full page starts after start', async () => {
      const { service } = setup([active('agent:main:main')], { 'agent:main:main': full(2 * HOUR_MS) });
      const { agents } = await service.get(START);
      expect(agents[0].coveredFrom).toBe(START + 2 * HOUR_MS);
    });

    it('is null when a full page reaches back before start', async () => {
      const { service } = setup([active('agent:main:main')], { 'agent:main:main': full(-500) });
      expect((await service.get(START)).agents[0].coveredFrom).toBeNull();
    });

    it('is null for a short page', async () => {
      const { service } = setup([active('agent:main:main')], { 'agent:main:main': full(2 * HOUR_MS).slice(0, 999) });
      expect((await service.get(START)).agents[0].coveredFrom).toBeNull();
    });

    it('takes the later boundary of two truncated sessions of one agent', async () => {
      const { service } = setup([active('agent:main:main'), active('agent:main:subagent:x')], {
        'agent:main:main': full(2 * HOUR_MS),
        'agent:main:subagent:x': full(5 * HOUR_MS),
      });
      expect((await service.get(START)).agents[0].coveredFrom).toBe(START + 5 * HOUR_MS);
    });

    it('uses the oldest entry whatever the order of the page', async () => {
      const page = full(2 * HOUR_MS).reverse();
      const { service } = setup([active('agent:main:main')], { 'agent:main:main': page });
      expect((await service.get(START)).agents[0].coveredFrom).toBe(START + 2 * HOUR_MS);
    });
  });

  describe('failures', () => {
    it('marks a rejected session as no data for its agent and still counts the others', async () => {
      const { service } = setup([active('agent:main:main'), active('agent:linus:main')], {
        'agent:main:main': new Error('timeout'),
        'agent:linus:main': [entry(0)],
      });
      const { agents } = await service.get(START);
      expect(agents.map((a) => a.agentId)).toEqual(['linus', 'main']);
      expect(agents[0]).toMatchObject({ agentId: 'linus', coveredFrom: null });
      expect(agents[0].hours[0]).toBe(1);
      expect(agents[1].coveredFrom).toBe(NOW);
      expect(agents[1].hours.every((n) => n === 0)).toBe(true);
    });

    it('lets a failed session hide its agent hours as no data, while other sessions of it still add up', async () => {
      const { service } = setup([active('agent:main:main'), active('agent:main:subagent:x')], {
        'agent:main:main': new Error('boom'),
        'agent:main:subagent:x': [entry(0)],
      });
      const { agents } = await service.get(START);
      expect(agents[0].coveredFrom).toBe(NOW);
      expect(agents[0].hours[0]).toBe(1);
    });

    it('asks a failed session again next time, because failures are never cached', async () => {
      const logs: Record<string, Entry[] | Error> = { 'agent:main:main': new Error('timeout') };
      const { service, logCalls } = setup([active('agent:main:main')], logs);
      await service.get(START);
      logs['agent:main:main'] = [entry(0)];
      const second = await service.get(START);
      expect(logCalls()).toHaveLength(2);
      expect(second.agents[0].hours[0]).toBe(1);
      expect(second.agents[0].coveredFrom).toBeNull();
    });

    it('treats a malformed answer as a failure', async () => {
      const { service } = setup([active('agent:main:main')], {
        'agent:main:main': (async () => ({ nope: true })) as never,
      });
      expect((await service.get(START)).agents[0].coveredFrom).toBe(NOW);
    });

    it('rejects when the session list itself fails', async () => {
      const service = createAttentionActivity({ rpc: async () => { throw new Error('gateway down'); } });
      await expect(service.get(START)).rejects.toThrow('gateway down');
    });
  });

  describe('cache', () => {
    it('reuses a counted session while its activity is unchanged, and asks again when it changes', async () => {
      const { service, logCalls, state } = setup([active('agent:main:main', START + 100)], {
        'agent:main:main': [entry(0)],
      });
      const first = await service.get(START);
      const second = await service.get(START);
      expect(logCalls()).toHaveLength(1);
      expect(second).toEqual(first);

      state.sessions = [active('agent:main:main', START + 200)];
      await service.get(START);
      expect(logCalls()).toHaveLength(2);
    });

    it('asks again for a new day', async () => {
      const { service, logCalls } = setup([active('agent:main:main', START + 2 * 86_400_000)], {});
      await service.get(START);
      await service.get(START + 86_400_000);
      expect(logCalls()).toHaveLength(2);
    });

    it('keeps the truncation boundary of a cached session', async () => {
      const page = Array.from({ length: 1000 }, (_, i) => entry(3 * HOUR_MS + i));
      const { service, logCalls } = setup([active('agent:main:main')], { 'agent:main:main': page });
      await service.get(START);
      expect((await service.get(START)).agents[0].coveredFrom).toBe(START + 3 * HOUR_MS);
      expect(logCalls()).toHaveLength(1);
    });

    it('drops sessions missing from the latest list', async () => {
      const { service, logCalls, state } = setup([active('agent:main:main')], {});
      await service.get(START);
      state.sessions = [];
      await service.get(START);
      state.sessions = [active('agent:main:main')];
      await service.get(START);
      expect(logCalls()).toHaveLength(2);
    });
  });

  it('runs at most 3 logs calls at once', async () => {
    const keys = Array.from({ length: 8 }, (_, i) => `agent:a${i}:main`);
    let running = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const logs: Record<string, () => Promise<{ logs: Entry[] }>> = {};
    for (const key of keys) {
      logs[key] = () => {
        running += 1;
        peak = Math.max(peak, running);
        return new Promise((resolve) => {
          gates.push(() => { running -= 1; resolve({ logs: [entry(0)] }); });
        });
      };
    }
    const { service } = setup(keys.map((k) => active(k)), logs);
    const done = service.get(START);

    await nextTick();
    expect(running).toBe(3);
    while (gates.length) {
      gates.shift()!();
      await nextTick();
    }
    const { agents } = await done;
    expect(agents).toHaveLength(8);
    expect(peak).toBe(3);
  });

  it('never returns message content', async () => {
    const { service } = setup([active('agent:main:main')], { 'agent:main:main': [entry(0), entry(5, 'tool')] });
    expect(JSON.stringify(await service.get(START))).not.toContain('SECRET');
  });
});

function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
