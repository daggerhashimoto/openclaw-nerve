/** A day for the tests of the Desk: tasks, crons and chats, and the server that answers about them. */
import { vi } from 'vitest';
import type { KanbanTask } from '@/features/kanban/types';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { Session } from '@/types';
import type { SourceStatus } from '../types';

export const NOW = new Date(2026, 10, 28, 15, 0).getTime();
export const HOUR = 3_600_000;
export const at = (h: number, m = 0) => new Date(2026, 10, 28, h, m).getTime();
export const live = (): SourceStatus => ({ state: 'live', checkedAt: NOW });
export const LIVE_SOURCES = { tasks: live(), crons: live(), sessions: live() };

export function task(overrides: Partial<KanbanTask> = {}): KanbanTask {
  const built: KanbanTask = {
    id: 't1', title: 'Fix the flaky retry test', status: 'done', priority: 'normal', assignee: 'agent:forge', createdBy: 'operator',
    createdAt: NOW - 20 * HOUR, updatedAt: at(14, 12), version: 1, labels: [], columnOrder: 0, feedback: [],
    result: 'Patched the retry backoff and reran the suite.',
    run: { sessionKey: 'agent:forge:main', startedAt: at(13), endedAt: at(14), status: 'done' },
    ...overrides,
  };
  // Fixtures give their time as updatedAt; the store stamps completedAt as a task becomes done
  if (built.status === 'done' && !('completedAt' in overrides)) built.completedAt = built.updatedAt;
  return built;
}

export function cron(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'c1', name: 'Morning brief', enabled: true, scheduleKind: 'cron', payloadKind: 'agentTurn', lastStatus: 'ok',
    lastRun: new Date(at(7)).toISOString(), ...overrides,
  };
}

export const FORGE_MAIN: Session = { key: 'agent:forge:main', identityName: 'Forge', updatedAt: at(14, 30) };
export const SUBAGENT: Session = {
  key: 'agent:forge:subagent:fix', label: 'fix-retry', spawnedBy: 'agent:forge:main', status: 'done', endedAt: at(13, 40), updatedAt: at(13, 40),
};

interface FetchPlan {
  runs?: Record<string, unknown[] | 'fail'>;
  day?: { status: string; text?: string; updatedAt?: number; stale?: boolean } | 'fail';
}

/** The server: the runs of each cron, and the sentence of the day. */
export function stubFetch(plan: FetchPlan = {}) {
  const fetchMock = vi.fn(async (url: string) => {
    const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 502, json: async () => body });
    const runs = /^\/api\/crons\/([^/]+)\/runs$/.exec(url);
    if (runs) {
      const entries = plan.runs?.[decodeURIComponent(runs[1])] ?? [];
      if (entries === 'fail') return reply({ ok: false, error: 'gateway down' }, false);
      return reply({ ok: true, result: { entries, partial: false } });
    }
    if (url === '/api/attention/day-summary') {
      if (plan.day === 'fail') return reply({}, false);
      return reply({ summary: plan.day ?? { status: 'error' } });
    }
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** The facts the sentence was asked with, once it has been asked. */
export function factsAsked(fetchMock: ReturnType<typeof stubFetch>) {
  const call = fetchMock.mock.calls.find(([url]) => url === '/api/attention/day-summary') as unknown as [string, RequestInit] | undefined;
  if (!call) throw new Error('the sentence was not asked for');
  return (JSON.parse(String(call[1].body)) as { facts: { day: string; counts: unknown; done: string[]; failing: string[]; waiting: string[]; chats: string[] } }).facts;
}
