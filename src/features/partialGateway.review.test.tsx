/**
 * Paths that keep working on a gateway that lacks one method but has another way: a model change
 * through the HTTP fallback, a subagent through the parent, Skills through this host's CLI. And the
 * "not available" answers of a write, a skills listing and a usage read, each where it belongs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import type { Session } from '@/types';
import { fetchGatewayRoute, forgetGatewayRouteAnswers, gatewayRouteUnsupportedNow, publishGatewayMethods } from '@/lib/gatewayMethods';
import { GatewayRequestError } from '@/lib/gatewayRequestError';

const { gatewayRpc } = vi.hoisted(() => ({ gatewayRpc: vi.fn() }));
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({
    rpc: gatewayRpc,
    subscribe: () => () => {},
    connectionState: 'connected',
    model: 'stub/model-1',
    thinking: 'low',
  }),
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({
    currentSession: 'agent:ops:main',
    sessions: [{ key: 'agent:ops:main', model: 'stub/model-1' }],
    updateSession: vi.fn(),
    refreshSessions: vi.fn(async () => {}),
  }),
}));
vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false }),
}));
vi.mock('@/hooks/useServerEvents', () => ({
  useServerEvents: () => ({ connected: true, reconnectAttempts: 0 }),
}));

const UNSUPPORTED = { ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.', missing: 'x' };
/** Every method these views use, less what a test leaves out. */
const ALL = ['chat.send', 'chat.history', 'sessions.list', 'sessions.create', 'sessions.send', 'sessions.patch',
  'sessions.delete', 'agents.create', 'agents.delete', 'agents.files.get', 'agents.files.set', 'skills.status'];
const without = (...left: string[]) => new Set(ALL.filter((m) => !left.includes(m)));

let routes: Record<string, () => Response | Promise<Response>>;
let fetchMock: ReturnType<typeof vi.fn>;
const asked = (part: string, method?: string) => fetchMock.mock.calls.filter(([url, init]) => (
  String(url).startsWith(part) && (!method || (init as RequestInit | undefined)?.method === method)
)).length;

/** The page of SOUL.md in the Config tab. */
async function renderSoul() {
  const { ConfigTab } = await import('@/features/workspace/tabs/ConfigTab');
  const { resetPages, setPageOf } = await import('@/features/workspace/panel/panelPages');
  const { PanelContext } = await import('@/features/workspace/panel/panelContext');
  resetPages();
  setPageOf('config', 'file:soul@ops');
  const panel = { tab: 'config' as const, active: true, wide: false, compact: false, lost: { since: null, trying: false, tryNow: () => {} }, tell: () => {}, request: null };
  render(<PanelContext.Provider value={panel}><ConfigTab agentId="ops" /></PanelContext.Provider>);
}

beforeEach(() => {
  routes = {};
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const route = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (route) return routes[route]();
    if (url.startsWith('/api/gateway/models')) return Response.json({ models: [{ id: 'stub/model-1', label: 'model-1', provider: 'stub' }, { id: 'stub/model-2', label: 'model-2', provider: 'stub' }], error: null });
    if (url.startsWith('/api/gateway/session-info')) return Response.json({});
    if (url.startsWith('/api/sessions/runtime')) return Response.json({ ok: true, model: null });
    return Response.json({ ok: true });
  });
  vi.stubGlobal('fetch', fetchMock);
  gatewayRpc.mockReset();
  gatewayRpc.mockImplementation(async (method: string) => {
    throw new GatewayRequestError(`unknown method: ${method}`, 'INVALID_REQUEST');
  });
});

afterEach(() => {
  act(() => publishGatewayMethods(null));
  forgetGatewayRouteAnswers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('model change without sessions.patch (review thread 5)', () => {
  async function mountPicker() {
    const { useModelEffort } = await import('@/features/chat/components/useModelEffort');
    const hook = renderHook(() => useModelEffort());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    return hook;
  }

  it('keeps the model picker and changes the model through the HTTP fallback; effort stays off', async () => {
    act(() => publishGatewayMethods(without('sessions.patch')));
    routes['/api/gateway/session-patch'] = () => Response.json({ ok: true, model: 'stub/model-2' });
    const { result } = await mountPicker();

    expect(result.current.controlsDisabled).toBe(false);
    expect(result.current.modelChangeUnavailable).toBe(false);
    expect(result.current.effortChangeUnavailable).toBe(true);

    await act(async () => { await result.current.handleModelChange('stub/model-2'); });
    expect(asked('/api/gateway/session-patch', 'POST')).toBe(1);
    expect(result.current.uiError).toBeNull();
  });

  it('turns the picker off for the connection once the fallback answers "not available"', async () => {
    act(() => publishGatewayMethods(without('sessions.patch')));
    routes['/api/gateway/session-patch'] = () => Response.json(UNSUPPORTED, { status: 501 });
    const { result } = await mountPicker();

    await act(async () => { await result.current.handleModelChange('stub/model-2'); });
    expect(result.current.modelChangeUnavailable).toBe(true);
    await act(async () => { await result.current.handleModelChange('stub/model-2'); });
    expect(asked('/api/gateway/session-patch', 'POST')).toBe(1);
  });

  it.each([['lists sessions.patch', new Set(ALL)], ['sends no list', null]])('leaves both controls on when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    const { result } = await mountPicker();
    expect(result.current.controlsDisabled).toBe(false);
    expect(result.current.modelChangeUnavailable).toBe(false);
    expect(result.current.effortChangeUnavailable).toBe(false);
  });
});

describe('Create session without the create methods (review thread 6)', () => {
  const SESSIONS: Session[] = [{ sessionKey: 'agent:ops:main', label: 'Ops' }];
  async function renderList() {
    const { SessionList } = await import('@/features/sessions/SessionList');
    render(<SessionList sessions={SESSIONS} currentSession="" busyState={{}} onSelect={() => {}} onRefresh={() => {}} onSpawn={vi.fn(async () => {})} />);
  }

  it('keeps Create session while a subagent can be started through its parent (sessions.list and chat.send)', async () => {
    act(() => publishGatewayMethods(without('agents.create', 'sessions.create')));
    await renderList();
    expect(screen.getByRole('button', { name: 'New agent' })).toBeInTheDocument();
  });

  it('hides it when there is no way at all', async () => {
    act(() => publishGatewayMethods(new Set(['chat.history', 'sessions.list'])));
    await renderList();
    expect(screen.queryByRole('button', { name: 'New agent' })).not.toBeInTheDocument();
  });
});

describe('a workspace file the gateway can read but not write (review thread 3)', () => {
  it('reports a typed 501 on save as unavailable, keeps the file, and sets no error', async () => {
    routes['/api/workspace/soul?'] = () => Response.json({ ok: true, content: 'soul', remoteWorkspace: true });
    routes['/api/workspace/soul'] = () => Response.json({ ...UNSUPPORTED, remoteWorkspace: true }, { status: 501 });
    const { useWorkspaceFile } = await import('@/features/workspace/hooks/useWorkspaceFile');
    const { result } = renderHook(() => useWorkspaceFile('ops'));
    await act(async () => { await result.current.load('soul'); });

    let saved: string | undefined;
    await act(async () => { saved = await result.current.save('soul', 'new soul'); });

    expect(saved).toBe('unavailable');
    expect(result.current.error).toBeNull();
    expect(result.current.content).toBe('soul');
    expect(result.current.writeUnavailable).toBe(true);
  });

  it('offers no Edit for a file the server says cannot be saved', async () => {
    act(() => publishGatewayMethods(without('agents.files.set')));
    routes['/api/workspace/'] = () => Response.json({ ok: true, content: 'soul', remoteWorkspace: true, readOnly: true });
    routes['/api/files/tree'] = () => Response.json({ ok: true, entries: [] });
    await renderSoul();
    expect(await screen.findByText('soul')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  });

  it('offers Edit as before when the gateway lists agents.files.set', async () => {
    act(() => publishGatewayMethods(new Set(ALL)));
    routes['/api/workspace/'] = () => Response.json({ ok: true, content: 'soul', remoteWorkspace: true });
    routes['/api/files/tree'] = () => Response.json({ ok: true, entries: [] });
    await renderSoul();
    expect(await screen.findByText('soul')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });
});

describe('Skills (review threads 2, 7 and 8)', () => {
  it('asks this host for skills even when the gateway lists no skills.status', async () => {
    act(() => publishGatewayMethods(without('skills.status')));
    routes['/api/skills'] = () => Response.json({ ok: true, skills: [] });
    const { resetSkills, useSkills } = await import('@/features/workspace/hooks/useSkills');
    resetSkills();
    const { result } = renderHook(() => useSkills('ops'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(asked('/api/skills')).toBe(1);
    expect(result.current.unavailable).toBe(false);
  });

  it('is unavailable after the route says so, even with no method list, and loads again on a new connection', async () => {
    let answer: () => Response = () => Response.json(UNSUPPORTED);
    routes['/api/skills'] = () => answer();
    const { resetSkills, useSkills } = await import('@/features/workspace/hooks/useSkills');
    resetSkills();
    const { result } = renderHook(() => useSkills('ops'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(result.current.unavailable).toBe(true);

    answer = () => Response.json({ ok: true, skills: [{ name: 'weather', eligible: true }] });
    act(() => forgetGatewayRouteAnswers());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(asked('/api/skills')).toBe(2);
    expect(result.current.unavailable).toBe(false);
    expect(result.current.skills).toHaveLength(1);
  });
});

describe('usage reads that answer out of order (review thread 9)', () => {
  it('never lets an older "not available" replace a newer report', async () => {
    let releaseOld!: () => void;
    let call = 0;
    routes['/api/tokens'] = () => {
      call += 1;
      if (call === 2) {
        return new Promise<Response>((resolve) => { releaseOld = () => resolve(Response.json(UNSUPPORTED)); });
      }
      return Response.json({ entries: [], totalCost: 1.5, source: 'gateway', range: '30d' });
    };
    const { useDashboardData } = await import('@/hooks/useDashboardData');
    const { result } = renderHook(() => useDashboardData({ agentId: 'ops', usageOpen: true }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    let older!: Promise<void>;
    act(() => { older = result.current.refreshTokens(); });
    await act(async () => { await result.current.refreshTokens(); });
    expect(result.current.tokenData?.totalCost).toBe(1.5);

    await act(async () => { releaseOld(); await older; });
    expect(result.current.tokenData?.code).toBeUndefined();
    expect(result.current.tokenData?.totalCost).toBe(1.5);
  });
});

describe('the new-session dialog on a gateway with no catalog', () => {
  it('reads the catalog through the per-connection answer and shows no load error', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    act(() => publishGatewayMethods(new Set(ALL)));
    routes['/api/gateway/models'] = () => Response.json({ models: [], source: 'config', ...UNSUPPORTED });
    const { SpawnAgentDialog } = await import('@/features/sessions/SpawnAgentDialog');
    render(<SpawnAgentDialog open onOpenChange={() => {}} onSpawn={vi.fn(async () => {})} />);
    (await screen.findByText('New agent')).click();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(screen.queryByText('Could not load configured models')).not.toBeInTheDocument();
    expect(screen.queryByText('Not available on this gateway.')).not.toBeInTheDocument();
    render(<SpawnAgentDialog open onOpenChange={() => {}} onSpawn={vi.fn(async () => {})} />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(asked('/api/gateway/models')).toBe(1);
  });
});

describe('incremental review: answers that hold for one connection only', () => {
  it('offers Edit for a file read through the gateway when the save goes to this host (thread 15)', async () => {
    act(() => publishGatewayMethods(without('agents.files.set')));
    routes['/api/workspace/'] = () => Response.json({ ok: true, content: 'soul', remoteWorkspace: true });
    routes['/api/files/tree'] = () => Response.json({ ok: true, entries: [] });
    await renderSoul();
    expect(await screen.findByText('soul')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('forgets a refused save on the next connection, keeping the file (thread 14)', async () => {
    routes['/api/workspace/soul?'] = () => Response.json({ ok: true, content: 'soul', remoteWorkspace: true });
    routes['/api/workspace/soul'] = () => Response.json({ ...UNSUPPORTED, remoteWorkspace: true }, { status: 501 });
    const { useWorkspaceFile } = await import('@/features/workspace/hooks/useWorkspaceFile');
    const { result } = renderHook(() => useWorkspaceFile('ops'));
    await act(async () => { await result.current.load('soul'); });
    await act(async () => { await result.current.save('soul', 'new soul'); });
    expect(result.current.writeUnavailable).toBe(true);

    act(() => forgetGatewayRouteAnswers());
    expect(result.current.writeUnavailable).toBeFalsy();
    expect(result.current.content).toBe('soul');
  });

  it('reads the catalog again on the next connection after "not available" (thread 12)', async () => {
    let catalog: () => Response = () => Response.json({ models: [], source: 'config', ...UNSUPPORTED });
    routes['/api/gateway/models'] = () => catalog();
    const { useModelEffort } = await import('@/features/chat/components/useModelEffort');
    const { result } = renderHook(() => useModelEffort());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(result.current.modelOptions.some((o) => o.value === 'stub/model-2')).toBe(false);

    catalog = () => Response.json({ models: [{ id: 'stub/model-1', label: 'model-1', provider: 'stub' }, { id: 'stub/model-2', label: 'model-2', provider: 'stub' }], error: null });
    act(() => forgetGatewayRouteAnswers());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(result.current.modelOptions.some((o) => o.value === 'stub/model-2')).toBe(true);
  });

  it('lets a Refresh list skills that appeared on this host after "not available" (thread 11)', async () => {
    let answer: () => Response = () => Response.json({ skills: [], ...UNSUPPORTED });
    routes['/api/skills'] = () => answer();
    const { resetSkills, useSkills } = await import('@/features/workspace/hooks/useSkills');
    resetSkills();
    const { result } = renderHook(() => useSkills('ops'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(result.current.unavailable).toBe(true);

    answer = () => Response.json({ ok: true, skills: [{ name: 'weather', eligible: true }] });
    await act(async () => { await result.current.refresh(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(result.current.unavailable).toBe(false);
    expect(result.current.skills).toHaveLength(1);
  });

  it('keeps a usable default model when the gateway has no catalog (thread 13)', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    act(() => publishGatewayMethods(new Set(ALL)));
    routes['/api/gateway/models'] = () => Response.json({ models: [], source: 'config', ...UNSUPPORTED });
    const { SpawnAgentDialog } = await import('@/features/sessions/SpawnAgentDialog');
    render(<SpawnAgentDialog open onOpenChange={() => {}} onSpawn={vi.fn(async () => {})} />);
    (await screen.findByText('New agent')).click();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const select = screen.getByRole('button', { name: /Select model/ });
    expect(select).not.toBeDisabled();
    expect(screen.queryByText('No configured models')).not.toBeInTheDocument();
  });

  it('does not keep an answer to a request made before the socket closed (thread 16)', async () => {
    let release!: () => void;
    routes['/api/tokens'] = () => new Promise<Response>((resolve) => { release = () => resolve(Response.json(UNSUPPORTED)); });
    const pending = fetchGatewayRoute('/api/tokens');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    forgetGatewayRouteAnswers();
    release();
    await pending;
    expect(gatewayRouteUnsupportedNow('/api/tokens')).toBe(false);
  });
});
