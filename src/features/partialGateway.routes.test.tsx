/**
 * Nerve's own routes that can answer "not available on this gateway" (501, gateway_unsupported) are
 * asked at most once per connection: no request when the connect reply already says the method is
 * absent, one when only the route can say so, and none after that (polls, follow-ups, other views)
 * until the socket closes. With every method listed, or no list at all, each hook asks as before.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  fetchGatewayRoute,
  forgetGatewayRouteAnswers,
  gatewayRouteUnsupportedNow,
  publishGatewayMethods,
  workspaceFilesRouteKey,
} from '@/lib/gatewayMethods';

const { sessionMock } = vi.hoisted(() => ({
  sessionMock: { currentSession: 'agent:ops:main' },
}));
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({
    rpc: vi.fn(async () => ({})),
    subscribe: () => () => {},
    connectionState: 'connected',
    model: 'stub/model-1',
    thinking: 'low',
  }),
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    currentSession: sessionMock.currentSession,
    sessions: [{ key: sessionMock.currentSession, model: 'stub/model-1' }],
    updateSession: vi.fn(),
    refreshSessions: vi.fn(async () => {}),
  }),
}));
vi.mock('@/hooks/useServerEvents', () => ({
  useServerEvents: () => ({ connected: true, reconnectAttempts: 0 }),
}));

const UNSUPPORTED = { ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.', missing: 'x' };
const FULL = new Set(['chat.send', 'cron.list', 'agents.files.get', 'skills.status', 'models.list']);
const WITHOUT_CRONS = new Set(['chat.send']);

/** Which routes answer "not available"; everything else answers a plain success. */
let unsupported: RegExp | null = null;
let fetchMock: ReturnType<typeof vi.fn>;
const asked = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(part)).length;

function answer(url: string): Response {
  // A read the page makes on its own gets "not available" as a 200 with the typed body
  if (unsupported?.test(url)) return Response.json(UNSUPPORTED);
  if (url.startsWith('/api/crons')) return Response.json({ ok: true, result: { jobs: [] } });
  if (url.startsWith('/api/tokens')) return Response.json({ entries: [], totalCost: 0, source: 'gateway', range: '30d' });
  if (url.startsWith('/api/gateway/models')) return Response.json({ models: [{ id: 'stub/model-1', label: 'model-1', provider: 'stub' }], error: null });
  if (url.startsWith('/api/workspace/')) return Response.json({ ok: true, content: 'text' });
  if (url.startsWith('/api/skills')) return Response.json({ ok: true, skills: [] });
  if (url.startsWith('/api/workspace')) return Response.json({ ok: true, files: [] });
  if (url.startsWith('/api/memories')) return Response.json([]);
  if (url.startsWith('/api/gateway/session-info')) return Response.json({});
  if (url.startsWith('/api/sessions/runtime')) return Response.json({ ok: true, model: null });
  return Response.json({});
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  unsupported = null;
  fetchMock = vi.fn(async (input: RequestInfo | URL) => answer(String(input)));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  act(() => publishGatewayMethods(null));
  forgetGatewayRouteAnswers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('fetchGatewayRoute', () => {
  it('remembers a typed 501 under the route and answers it again without a request', async () => {
    unsupported = /^\/api\/tokens/;
    const first = await fetchGatewayRoute('/api/tokens?range=30d');
    const second = await fetchGatewayRoute('/api/tokens?range=7d');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(UNSUPPORTED);
    expect(asked('/api/tokens')).toBe(1);
    expect(gatewayRouteUnsupportedNow('/api/tokens')).toBe(true);
  });

  it('asks again once the socket closed (a new connection)', async () => {
    unsupported = /^\/api\/tokens/;
    await fetchGatewayRoute('/api/tokens');
    forgetGatewayRouteAnswers();
    await fetchGatewayRoute('/api/tokens');
    expect(asked('/api/tokens')).toBe(2);
  });

  it('replays an action\'s 501 with its status', async () => {
    fetchMock.mockImplementation(async () => Response.json(UNSUPPORTED, { status: 501 }));
    await fetchGatewayRoute('/api/gateway/session-patch', { method: 'POST' });
    const again = await fetchGatewayRoute('/api/gateway/session-patch', { method: 'POST' });
    expect(again.status).toBe(501);
    expect(asked('/api/gateway/session-patch')).toBe(1);
  });

  it('remembers nothing for any other answer, a plain 501 included', async () => {
    fetchMock.mockImplementation(async () => Response.json({ ok: false, error: 'boom' }, { status: 501 }));
    await fetchGatewayRoute('/api/crons');
    await fetchGatewayRoute('/api/crons');
    expect(asked('/api/crons')).toBe(2);
    expect(gatewayRouteUnsupportedNow('/api/crons')).toBe(false);
  });

  it('shares one answer across the routes a caller keys together', async () => {
    unsupported = /^\/api\/workspace\/chatPathLinks/;
    await fetchGatewayRoute('/api/workspace/chatPathLinks?agentId=ops', undefined, workspaceFilesRouteKey('ops'));
    const soul = await fetchGatewayRoute('/api/workspace/soul?agentId=ops', undefined, workspaceFilesRouteKey('ops'));
    await fetchGatewayRoute('/api/workspace/soul?agentId=other', undefined, workspaceFilesRouteKey('other'));

    expect(await soul.json()).toEqual(UNSUPPORTED);
    expect(asked('/api/workspace/soul?agentId=ops')).toBe(0);
    expect(asked('/api/workspace/soul?agentId=other')).toBe(1);
  });
});

describe('useCrons (Crons tab, polled every 30 s while open)', () => {
  async function mountCrons() {
    const { useCrons } = await import('@/features/workspace/hooks/useCrons');
    const hook = renderHook(() => useCrons({ active: true }));
    await advance(0);
    return hook;
  }

  it('asks nothing when the connect reply lists no cron.list', async () => {
    act(() => publishGatewayMethods(WITHOUT_CRONS));
    await mountCrons();
    await advance(4 * 30_000);
    expect(asked('/api/crons')).toBe(0);
  });

  it('asks once when only the route can say so, and not again across polls until a new connection', async () => {
    unsupported = /^\/api\/crons/;
    const { result } = await mountCrons();
    await advance(4 * 30_000);
    expect(asked('/api/crons')).toBe(1);
    expect(result.current.unavailable).toBe(true);

    act(() => forgetGatewayRouteAnswers());
    await advance(4 * 30_000);
    expect(asked('/api/crons')).toBe(2);
  });

  it.each([['lists every method', FULL], ['sends no list', null]])('polls as before when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    await mountCrons();
    const atMount = asked('/api/crons');
    await advance(4 * 30_000);
    expect(atMount).toBeGreaterThan(0);
    expect(asked('/api/crons')).toBe(atMount + 4);
  });
});

describe('useAttentionSources (Desk crons, polled every 60 s)', () => {
  async function mountDesk() {
    const { useAttentionSources } = await import('@/features/attention/useAttentionSources');
    const hook = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: false }));
    await advance(0);
    return hook;
  }

  it('asks nothing when the connect reply lists no cron.list', async () => {
    act(() => publishGatewayMethods(WITHOUT_CRONS));
    const { result } = await mountDesk();
    await advance(4 * 60_000);
    expect(asked('/api/crons')).toBe(0);
    expect(result.current.sources.crons).toEqual({ state: 'off' });
  });

  it('asks once when only the route can say so, then the source is off and not polled', async () => {
    unsupported = /^\/api\/crons/;
    const { result } = await mountDesk();
    await advance(4 * 60_000);
    expect(asked('/api/crons')).toBe(1);
    expect(result.current.sources.crons).toEqual({ state: 'off' });
  });

  it.each([['lists every method', FULL], ['sends no list', null]])('polls as before when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    await mountDesk();
    await advance(4 * 60_000);
    expect(asked('/api/crons')).toBe(5);
  });
});

describe('useDashboardData (usage, polled every 60 s)', () => {
  async function mountDashboard() {
    const { useDashboardData } = await import('@/hooks/useDashboardData');
    const hook = renderHook(() => useDashboardData({ agentId: 'ops', usageOpen: true }));
    await advance(0);
    return hook;
  }

  it('asks once when the route says the gateway has no usage, and keeps that answer on screen', async () => {
    unsupported = /^\/api\/tokens/;
    const { result } = await mountDashboard();
    await advance(4 * 60_000);
    expect(asked('/api/tokens')).toBe(1);
    expect(result.current.tokenData?.code).toBe('gateway_unsupported');

    act(() => result.current.setTokenRange('7d'));
    await advance(0);
    expect(asked('/api/tokens')).toBe(1);
  });

  it.each([['lists every method', FULL], ['sends no list', null]])('polls as before when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    await mountDashboard();
    await advance(4 * 60_000);
    expect(asked('/api/tokens')).toBe(5);
  });
});

describe('useModelEffort (model catalog, with follow-ups at 3 s and 10 s)', () => {
  async function mountPicker() {
    const { useModelEffort } = await import('@/features/chat/components/useModelEffort');
    const hook = renderHook(() => useModelEffort());
    await advance(0);
    return hook;
  }

  it('asks once when the route has no catalog: no follow-ups, and none for the next agent', async () => {
    unsupported = /^\/api\/gateway\/models/;
    sessionMock.currentSession = 'agent:ops:main';
    const { rerender, result } = await mountPicker();
    await advance(15_000);
    expect(asked('/api/gateway/models')).toBe(1);
    expect(result.current.uiError).toBeNull();

    sessionMock.currentSession = 'agent:other:main';
    rerender();
    await advance(15_000);
    expect(asked('/api/gateway/models')).toBe(1);
  });

  it.each([['lists every method', FULL], ['sends no list', null]])('follows up as before when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    sessionMock.currentSession = `agent:fresh-${methods ? 'full' : 'none'}:main`;
    await mountPicker();
    await advance(15_000);
    expect(asked('/api/gateway/models')).toBe(3);
  });
});

describe('useWorkspaceFile (Config tab files)', () => {
  it('asks once per agent: another file of the same agent is answered from memory', async () => {
    unsupported = /^\/api\/workspace\/[a-zA-Z]+\?agentId=ops/;
    const { useWorkspaceFile } = await import('@/features/workspace/hooks/useWorkspaceFile');
    const { result } = renderHook(() => useWorkspaceFile('ops'));
    await act(async () => { await result.current.load('soul'); });
    await act(async () => { await result.current.load('tools'); });
    expect(asked('/api/workspace/soul')).toBe(1);
    expect(asked('/api/workspace/tools')).toBe(0);
    expect(result.current.unavailable).toBe(true);
  });

  it('reads every file as before when the route answers', async () => {
    act(() => publishGatewayMethods(FULL));
    const { useWorkspaceFile } = await import('@/features/workspace/hooks/useWorkspaceFile');
    const { result } = renderHook(() => useWorkspaceFile('ops'));
    await act(async () => { await result.current.load('soul'); });
    await act(async () => { await result.current.load('soul'); });
    expect(asked('/api/workspace/soul')).toBe(2);
    expect(result.current.content).toBe('text');
  });
});

describe('useSkills', () => {
  it('asks once when the route says no skills, again only when the operator refreshes', async () => {
    unsupported = /^\/api\/skills/;
    const { useSkills } = await import('@/features/workspace/hooks/useSkills');
    const { result, rerender } = renderHook(() => useSkills('ops'));
    await advance(0);
    rerender();
    await advance(60_000);
    expect(asked('/api/skills')).toBe(1);

    await act(async () => { await result.current.refresh(); });
    await advance(0);
    expect(asked('/api/skills')).toBe(2);
    expect(result.current.unavailable).toBe(true);
    expect(result.current.error).toBeNull();
  });
});

describe('Desk summary reads answered "not available" (a typed 200)', () => {
  it('gives every thread no summary rather than a failed or malformed read', async () => {
    unsupported = /^\/api\/attention\/summaries/;
    const { fetchSummaries } = await import('@/features/attention/useAttentionSummaries');
    expect(await fetchSummaries(['agent:ops:main', 'agent:ops:subagent:a'])).toEqual({
      'agent:ops:main': { status: 'empty' },
      'agent:ops:subagent:a': { status: 'empty' },
    });
  });

  it('gives the day brief a complete answer with nothing to say', async () => {
    unsupported = /^\/api\/attention\/day-summary/;
    const { fetchDaySummary } = await import('@/features/attention/today/useDaySummary');
    expect(await fetchDaySummary({ day: '2026-12-10' })).toEqual({ status: 'ready' });
  });
});
