/**
 * Each feature gate, three ways: the connected Gateway lists the method (works as always), lists
 * methods without it (no request, hidden or "Not available on this gateway"), or sends no list at
 * all (unknown: works as always).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { forgetGatewayRouteAnswers, publishGatewayMethods } from '@/lib/gatewayMethods';

const gatewayMock = vi.hoisted(() => ({
  rpc: vi.fn(async (): Promise<unknown> => ({ approvals: [], questions: [] })),
  subscribe: vi.fn(() => () => {}),
}));
vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({ connectionState: 'connected', rpc: gatewayMock.rpc, subscribe: gatewayMock.subscribe }),
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ sessions: [], identityNames: {}, agentName: 'Atlas', currentSession: '', sessionsReady: true, refreshSessions: vi.fn() }),
}));
vi.mock('@/features/dashboard/useLimits', () => ({
  useLimits: () => ({ codexLimits: null, claudeLimits: null, codexLastChecked: null, claudeLastChecked: null }),
}));

const ALL_BUT = (...left: string[]) => new Set(
  ['chat.send', 'chat.history', 'sessions.list', 'cron.list', 'cron.add', 'exec.approval.list', 'question.list',
    'sessions.reset', 'talk.catalog', 'talk.client.create', 'skills.status', 'agents.files.get', 'gateway.restart.request']
    .filter((m) => !left.includes(m)),
);
const FULL = ALL_BUT();

let fetchMock: ReturnType<typeof vi.fn>;
const fetched = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part)).length;

beforeEach(() => {
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { jobs: [] }, skills: [] }) }));
  vi.stubGlobal('fetch', fetchMock);
  gatewayMock.rpc.mockClear();
});

afterEach(() => {
  act(() => publishGatewayMethods(null));
  forgetGatewayRouteAnswers();
  vi.unstubAllGlobals();
});

const cases: Array<[string, ReadonlySet<string> | null]> = [['lists it', FULL], ['sends no list', null]];

describe('Crons tab (cron.list, cron.add)', () => {
  async function renderCrons() {
    const { useCrons } = await import('@/features/workspace/hooks/useCrons');
    const { CronsTab } = await import('@/features/workspace/tabs/CronsTab');
    function Tab() {
      const crons = useCrons({ active: true });
      return <CronsTab crons={crons} />;
    }
    return render(<Tab />);
  }

  it.each(cases)('loads crons and offers New cron when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    await renderCrons();
    await waitFor(() => expect(fetched('/api/crons')).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: 'New cron' })).toBeInTheDocument();
    expect(screen.queryByText('Crons are not available here')).not.toBeInTheDocument();
  });

  it('asks for nothing and says so when the gateway lists no cron.list', async () => {
    act(() => publishGatewayMethods(ALL_BUT('cron.list')));
    await renderCrons();
    expect(await screen.findByText('Crons are not available here')).toBeInTheDocument();
    expect(fetched('/api/crons')).toBe(0);
  });

  it('hides New cron when the gateway lists cron.list but not cron.add', async () => {
    act(() => publishGatewayMethods(ALL_BUT('cron.add')));
    await renderCrons();
    await waitFor(() => expect(fetched('/api/crons')).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: 'New cron' })).not.toBeInTheDocument();
  });
});

describe('Desk sources (cron.list, exec.approval.list)', () => {
  it.each(cases)('polls crons and approvals when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    const { useAttentionSources } = await import('@/features/attention/useAttentionSources');
    const { useExecApprovals } = await import('@/features/attention/execApprovals');
    const sources = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: false }));
    const approvals = renderHook(() => useExecApprovals({ active: true, connected: true }));
    await waitFor(() => expect(fetched('/api/crons')).toBeGreaterThan(0));
    await waitFor(() => expect(gatewayMock.rpc).toHaveBeenCalledWith('exec.approval.list', {}));
    expect(sources.result.current.sources.crons.state).not.toBe('off');
    expect(approvals.result.current.status.state).not.toBe('off');
  });

  it('turns both sources off, polling nothing, when the gateway lists neither', async () => {
    act(() => publishGatewayMethods(ALL_BUT('cron.list', 'exec.approval.list')));
    const { useAttentionSources } = await import('@/features/attention/useAttentionSources');
    const { useExecApprovals } = await import('@/features/attention/execApprovals');
    const sources = renderHook(() => useAttentionSources({ active: true, kanbanEnabled: false }));
    const approvals = renderHook(() => useExecApprovals({ active: true, connected: true }));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(sources.result.current.sources.crons).toEqual({ state: 'off' });
    expect(approvals.result.current.status).toEqual({ state: 'off' });
    expect(fetched('/api/crons')).toBe(0);
    expect(gatewayMock.rpc).not.toHaveBeenCalledWith('exec.approval.list', {});
  });
});

describe('ask_user questions (question.list)', () => {
  async function mountQuestions() {
    const { useQuestions } = await import('@/features/questions/useQuestions');
    const rpc = vi.fn(async () => ({ questions: [] }));
    renderHook(() => useQuestions({ rpc, subscribe: () => () => {}, connectionState: 'connected', currentSessionKey: 'agent:main:main' }));
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    return rpc;
  }

  it.each(cases)('reads the pending list when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    expect(await mountQuestions()).toHaveBeenCalledWith('question.list', {});
  });

  it('does not ask when the gateway lists no question.list', async () => {
    act(() => publishGatewayMethods(ALL_BUT('question.list')));
    expect(await mountQuestions()).not.toHaveBeenCalled();
  });
});

describe('Skills (skills.status)', () => {
  async function renderSkills() {
    const { resetSkills, useSkills } = await import('@/features/workspace/hooks/useSkills');
    const { SkillsPage } = await import('@/features/workspace/config/SkillsPage');
    resetSkills();
    function Page() {
      return <SkillsPage agentName="Atlas" skills={useSkills('main')} onBack={() => {}} />;
    }
    render(<Page />);
  }

  it.each(cases)('lists skills when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    await renderSkills();
    await waitFor(() => expect(fetched('/api/skills')).toBe(1));
    expect(await screen.findByText('Atlas has no skills yet')).toBeInTheDocument();
  });

  it('says so after this host answers it has no skills to list (no CLI, no skills.status)', async () => {
    act(() => publishGatewayMethods(ALL_BUT('skills.status')));
    fetchMock.mockImplementation(async (url: string) => (String(url).startsWith('/api/skills')
      ? Response.json({ skills: [], ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.', missing: 'openclaw-cli' })
      : { ok: true, status: 200, json: async () => ({ ok: true, result: { jobs: [] }, skills: [] }) }));
    await renderSkills();
    expect(await screen.findByText('Skills are not available here')).toBeInTheDocument();
    expect(fetched('/api/skills')).toBe(1);
  });
});

describe('Gateway restart control (gateway.restart.request)', () => {
  async function renderSettings() {
    const { ConnectionSettings } = await import('@/features/settings/ConnectionSettings');
    render(
      <ConnectionSettings
        url="ws://127.0.0.1:18789" token="" onUrlChange={() => {}} onTokenChange={() => {}}
        onReconnect={() => {}} connectionState="connected" onGatewayRestart={() => {}}
      />,
    );
  }

  it.each(cases)('is offered when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    await renderSettings();
    expect(screen.getByText('Restart the gateway')).toBeInTheDocument();
  });

  it('is hidden when the gateway lists no gateway.restart.request', async () => {
    act(() => publishGatewayMethods(ALL_BUT('gateway.restart.request')));
    await renderSettings();
    expect(screen.queryByText('Restart the gateway')).not.toBeInTheDocument();
  });
});

describe('Memory tab on a workspace that lives on the gateway (agents.files.get)', () => {
  async function renderMemory() {
    const answer = { ok: true, memory: '## Notes\n- One\n', days: [], older: false, daily: 'unavailable' };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(answer)));
    const { MemoryTab } = await import('@/features/memory/MemoryTab');
    render(<MemoryTab agentId="main" />);
  }
  afterEach(() => vi.unstubAllGlobals());

  it.each(cases)('keeps the sandboxed-workspace note when the gateway %s', async (_label, methods) => {
    act(() => publishGatewayMethods(methods));
    await renderMemory();
    expect(await screen.findByText(/workspace is in a sandbox/)).toBeInTheDocument();
    expect(screen.queryByText('One')).not.toBeInTheDocument();
  });

  it('says the gateway does not offer memory when it lists no agents.files.get', async () => {
    act(() => publishGatewayMethods(ALL_BUT('agents.files.get')));
    await renderMemory();
    expect(await screen.findByRole('heading', { name: 'Memory is not available here' })).toBeInTheDocument();
    expect(screen.queryByText(/workspace is in a sandbox/)).not.toBeInTheDocument();
  });
});

describe('Usage panel (the 501 from /api/tokens)', () => {
  it('shows the unavailable state, and no spend, for a typed answer', async () => {
    const { TokenUsage } = await import('@/features/dashboard/TokenUsage');
    render(<TokenUsage data={{ entries: [], totalCost: 0, source: 'gateway', range: '30d', code: 'gateway_unsupported', error: 'Not available on this gateway.' }} onRangeChange={() => {}} />);
    expect(screen.getByText('Not available on this gateway')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/OpenClaw estimates/)).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'Date range' })).not.toBeInTheDocument();
  });

  it('shows usage as before otherwise', async () => {
    const { TokenUsage } = await import('@/features/dashboard/TokenUsage');
    render(<TokenUsage data={{ entries: [], totalCost: 0, source: 'gateway', range: '30d' }} onRangeChange={() => {}} />);
    expect(screen.queryByText('Not available on this gateway')).not.toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Date range' })).toBeInTheDocument();
  });
});
