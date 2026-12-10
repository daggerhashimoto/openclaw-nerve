/**
 * Everything the client learns from a gateway answer holds for one connection. Each kind is checked
 * across a reconnect to a gateway with a different method list, both ways: it gains what it lacked,
 * it loses what it had. A new connection is `startNewConnection` below: what the socket hook does on
 * a connect reply after an earlier one (publish the new list, forget the route answers).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import { forgetGatewayRouteAnswers, publishGatewayMethods } from '@/lib/gatewayMethods';
import { GatewayRequestError } from '@/lib/gatewayRequestError';

const { gatewayRpc } = vi.hoisted(() => ({ gatewayRpc: vi.fn() }));
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({ rpc: gatewayRpc, subscribe: () => () => {}, connectionState: 'connected', model: 'stub/model-1', thinking: 'low' }),
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    currentSession: 'agent:ops:main',
    sessions: [{ key: 'agent:ops:main', model: 'stub/model-1' }],
    updateSession: vi.fn(),
    refreshSessions: vi.fn(async () => {}),
  }),
}));
vi.mock('@/hooks/useServerEvents', () => ({ useServerEvents: () => ({ connected: true, reconnectAttempts: 0 }) }));

const UNSUPPORTED = { ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.', missing: 'x' };
const FULL = new Set(['chat.send', 'cron.list', 'cron.add', 'agents.create', 'agents.files.get', 'agents.files.set', 'models.list', 'sessions.patch']);
const PARTIAL = new Set(['chat.send']);

let routes: Record<string, () => Response | Promise<Response>>;
let fetchMock: ReturnType<typeof vi.fn>;
const asked = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(part)).length;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function startNewConnection(methods: ReadonlySet<string> | null) {
  act(() => {
    forgetGatewayRouteAnswers();
    publishGatewayMethods(methods);
  });
}

beforeEach(() => {
  routes = {};
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const route = Object.keys(routes).sort((a, b) => b.length - a.length).find((prefix) => url.startsWith(prefix));
    if (route) return routes[route]();
    return Response.json({ ok: true });
  });
  vi.stubGlobal('fetch', fetchMock);
  gatewayRpc.mockReset();
  gatewayRpc.mockImplementation(async (method: string) => { throw new GatewayRequestError(`unknown method: ${method}`, 'INVALID_REQUEST'); });
});

afterEach(() => {
  act(() => publishGatewayMethods(null));
  forgetGatewayRouteAnswers();
  vi.unstubAllGlobals();
});

describe('a method list (Desk crons source)', () => {
  it('turns the source on when a new connection lists cron.list, and off when the next one does not', async () => {
    routes['/api/crons'] = () => Response.json({ ok: true, result: { jobs: [] } });
    act(() => publishGatewayMethods(PARTIAL));
    const { useAttentionSources } = await import('@/features/attention/useAttentionSources');
    const { result } = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: false }));
    await flush();
    expect(result.current.sources.crons).toEqual({ state: 'off' });
    expect(asked('/api/crons')).toBe(0);

    startNewConnection(FULL);
    await flush();
    expect(asked('/api/crons')).toBe(1);
    expect(result.current.sources.crons.state).toBe('live');

    startNewConnection(PARTIAL);
    await flush();
    expect(result.current.sources.crons).toEqual({ state: 'off' });
  });
});

describe('a route answer (Crons tab)', () => {
  it('lists crons once the next connection offers them, and says unavailable again when the one after does not', async () => {
    let answer: () => Response = () => Response.json(UNSUPPORTED);
    routes['/api/crons'] = () => answer();
    const { useCrons } = await import('@/features/workspace/hooks/useCrons');
    const { result } = renderHook(() => useCrons({ active: true }));
    await flush();
    expect(result.current.unavailable).toBe(true);

    answer = () => Response.json({ ok: true, result: { jobs: [{ id: 'j1', name: 'Morning', enabled: true }] } });
    startNewConnection(null);
    await flush();
    expect(result.current.unavailable).toBe(false);
    expect(result.current.jobs).toHaveLength(1);

    answer = () => Response.json(UNSUPPORTED);
    startNewConnection(null);
    await act(async () => { await result.current.fetchJobs(); });
    expect(result.current.unavailable).toBe(true);
    expect(result.current.jobs).toHaveLength(0);
  });

  it('says run history is unavailable for the connection, and asks again on the next (review thread 2)', async () => {
    routes['/api/crons/'] = () => Response.json({ result: { entries: [] }, ...UNSUPPORTED, missing: 'cron.runs' });
    const { useCrons } = await import('@/features/workspace/hooks/useCrons');
    const { loadCronRuns } = await import('@/features/attention/today/useCronRuns');
    const { result } = renderHook(() => useCrons());
    await flush();

    expect(await result.current.fetchRuns('j1')).toEqual([]);
    expect(await result.current.fetchRuns('j2')).toEqual([]);
    expect(await loadCronRuns('j3')).toEqual([]);
    expect(asked('/api/crons/')).toBe(1);

    startNewConnection(null);
    await result.current.fetchRuns('j1');
    expect(asked('/api/crons/')).toBe(2);
  });
});

describe('a workspace file', () => {
  it('reads a file again on the next connection after "not available", and only on the next load after it loses them', async () => {
    let answer: () => Response = () => Response.json({ remoteWorkspace: true, ...UNSUPPORTED });
    routes['/api/workspace/soul'] = () => answer();
    const { useWorkspaceFile } = await import('@/features/workspace/hooks/useWorkspaceFile');
    const { result } = renderHook(() => useWorkspaceFile('ops'));
    await act(async () => { await result.current.load('soul'); });
    expect(result.current.unavailable).toBe(true);

    answer = () => Response.json({ ok: true, content: 'soul', remoteWorkspace: true });
    startNewConnection(FULL);
    await flush();
    expect(result.current.content).toBe('soul');
    expect(result.current.unavailable).toBeFalsy();

    answer = () => Response.json({ remoteWorkspace: true, ...UNSUPPORTED });
    startNewConnection(PARTIAL);
    await flush();
    expect(result.current.content).toBe('soul');
    await act(async () => { await result.current.load('soul'); });
    expect(result.current.unavailable).toBe(true);
  });

  it('asks whether a read-only file can be saved on the next connection, keeping what is shown (review thread 4)', async () => {
    let readOnly = true;
    let content = 'soul';
    routes['/api/workspace/soul'] = () => Response.json({ ok: true, content, remoteWorkspace: true, ...(readOnly ? { readOnly: true } : {}) });
    const { useWorkspaceFile } = await import('@/features/workspace/hooks/useWorkspaceFile');
    const { result } = renderHook(() => useWorkspaceFile('ops'));
    await act(async () => { await result.current.load('soul'); });
    expect(result.current.readOnly).toBe(true);

    readOnly = false;
    content = 'changed on the gateway';
    startNewConnection(FULL);
    await flush();
    expect(result.current.readOnly).toBeFalsy();
    expect(result.current.content).toBe('soul');
  });

  it('does not let a refusal from an earlier connection stop saves on this one (review thread 5)', async () => {
    let release!: () => void;
    routes['/api/workspace/soul?'] = () => Response.json({ ok: true, content: 'soul', remoteWorkspace: true });
    routes['/api/workspace/soul'] = () => new Promise<Response>((resolve) => {
      release = () => resolve(Response.json({ remoteWorkspace: true, ...UNSUPPORTED }, { status: 501 }));
    });
    const { useWorkspaceFile } = await import('@/features/workspace/hooks/useWorkspaceFile');
    const { result } = renderHook(() => useWorkspaceFile('ops'));
    await act(async () => { await result.current.load('soul'); });

    let saving!: Promise<string>;
    act(() => { saving = result.current.save('soul', 'draft'); });
    await flush();
    startNewConnection(FULL);
    let saved: string | undefined;
    await act(async () => { release(); saved = await saving; });

    expect(saved).toBe('unavailable');
    expect(result.current.writeUnavailable).toBeFalsy();
  });

  it('asks again on Refresh after "not available" (review body)', async () => {
    routes['/api/workspace/'] = () => Response.json({ remoteWorkspace: true, ...UNSUPPORTED });
    routes['/api/files/tree'] = () => Response.json({ ok: true, entries: [] });
    const { ConfigTab } = await import('@/features/workspace/tabs/ConfigTab');
    render(<ConfigTab agentId="ops" />);
    expect(await screen.findByText('Not available on this gateway')).toBeInTheDocument();
    const before = asked('/api/workspace/');

    await act(async () => { screen.getByRole('button', { name: 'Refresh file' }).click(); });
    await flush();
    expect(asked('/api/workspace/')).toBe(before + 1);
  });
});

describe('a catalog in the new-session dialog (review thread 3)', () => {
  it('reads the catalog again when a connection with one replies while the dialog is open', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    let answer: () => Response = () => Response.json({ models: [], source: 'config', ...UNSUPPORTED });
    routes['/api/gateway/models'] = () => answer();
    act(() => publishGatewayMethods(FULL));
    const { SpawnAgentDialog } = await import('@/features/sessions/SpawnAgentDialog');
    render(<SpawnAgentDialog open onOpenChange={() => {}} onSpawn={vi.fn(async () => {})} />);
    (await screen.findByText('New agent')).click();
    await flush();
    expect(asked('/api/gateway/models')).toBe(1);

    answer = () => Response.json({ models: [{ id: 'stub/model-2', label: 'model-2', provider: 'stub' }], error: null });
    startNewConnection(FULL);
    await flush();
    await flush();
    expect(asked('/api/gateway/models')).toBe(2);
    screen.getByRole('button', { name: /Select model/ }).click();
    expect(await screen.findByRole('option', { name: /model-2/ })).toBeInTheDocument();
  });
});
