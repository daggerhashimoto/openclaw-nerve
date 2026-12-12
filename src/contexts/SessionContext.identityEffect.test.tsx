import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const hoisted = vi.hoisted(() => ({
  gatewayNames: {} as Record<string, string>,
  roster: null as Promise<void> | null,
  workspaceName: 'Workspace Ops',
  workspaceStatus: 200,
  sessions: [{ key: 'agent:ops:main' }] as Array<{ key: string }>,
}));

const rpcMock = vi.hoisted(() => vi.fn(async (method: string) => {
  if (method === 'sessions.list') {
    return { sessions: [...hoisted.sessions] };
  }
  if (method === 'agents.list') {
    if (hoisted.roster) await hoisted.roster;
    return {
      agents: Object.entries(hoisted.gatewayNames).map(([id, name]) => ({ id, identity: { name } })),
    };
  }
  return {};
}));

vi.mock('./GatewayContext', () => ({
  useGateway: () => ({
    connectionState: 'connected',
    rpc: rpcMock,
    subscribe: () => () => {},
  }),
}));

vi.mock('./SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false }),
}));

import { SessionProvider, useSessionContext } from './SessionContext';
import { getSessionDisplayLabel } from '@/features/sessions/sessionKeys';

function Labels() {
  const { sessions, agentName } = useSessionContext();
  return (
    <div>
      {sessions.map((session) => (
        <span key={session.key}>{getSessionDisplayLabel(session, agentName)}</span>
      ))}
    </div>
  );
}

function Refresh() {
  const { refreshSessions } = useSessionContext();
  return <button type="button" onClick={() => void refreshSessions()}>Refresh</button>;
}

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe('SessionContext identity source', () => {
  beforeEach(() => {
    hoisted.gatewayNames = {};
    hoisted.roster = null;
    hoisted.workspaceName = 'Workspace Ops';
    hoisted.workspaceStatus = 200;
    hoisted.sessions = [{ key: 'agent:ops:main' }];
    vi.clearAllMocks();

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/server-info') {
        return json({ agentName: 'Kim', defaultAgentWorkspaceRoot: '/tmp' });
      }
      if (url.startsWith('/api/sessions/hidden')) return json({ ok: true, sessions: [] });
      if (url.startsWith('/api/workspace/identity')) {
        if (hoisted.workspaceStatus === 404) return json({ ok: false, error: 'not found' }, 404);
        if (hoisted.workspaceStatus === 500) return json({ ok: false, error: 'down' }, 500);
        return json({ ok: true, content: `- **Name:** ${hoisted.workspaceName}` });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;
  });

  const identityReads = () => vi.mocked(globalThis.fetch).mock.calls.filter(([url]) =>
    String(url).startsWith('/api/workspace/identity'));

  it('waits for gateway names before asking for only the missing files', async () => {
    let answer!: () => void;
    hoisted.roster = new Promise<void>(resolve => { answer = resolve; });
    hoisted.sessions.push({ key: 'agent:other:main' });
    hoisted.gatewayNames = { ops: 'Gateway Ops' };
    render(<SessionProvider><Labels /></SessionProvider>);
    await screen.findByText('ops');
    expect(identityReads()).toHaveLength(0);
    await act(async () => answer());
    await screen.findByText('Gateway Ops (ops)');
    expect(identityReads().map(([url]) => url)).toEqual(['/api/workspace/identity?agentId=other']);
  });

  it('falls back if the roster stalls and lets a late gateway name win', async () => {
    vi.useFakeTimers();
    try {
      let answer!: () => void;
      hoisted.roster = new Promise<void>(resolve => { answer = resolve; });
      hoisted.gatewayNames = { ops: 'Gateway Ops' };
      render(<SessionProvider><Labels /></SessionProvider>);
      await act(() => vi.advanceTimersByTimeAsync(2500));
      expect(screen.getByText('Workspace Ops (ops)')).toBeInTheDocument();
      await act(async () => answer());
      expect(screen.getByText('Gateway Ops (ops)')).toBeInTheDocument();
      expect(identityReads()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a pending file read when only the child list changes', async () => {
    const baseFetch = globalThis.fetch;
    let answer!: (res: Response) => void;
    const file = new Promise<Response>(resolve => { answer = resolve; });
    globalThis.fetch = vi.fn((url, init) => String(url).startsWith('/api/workspace/identity')
      ? file : baseFetch(url, init));
    render(<SessionProvider><Labels /><Refresh /></SessionProvider>);
    await waitFor(() => expect(identityReads()).toHaveLength(1));
    hoisted.sessions.push({ key: 'agent:ops:subagent:child' });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
    expect(identityReads()).toHaveLength(1);
    expect(identityReads()[0][1]?.signal?.aborted).toBe(false);
    await act(async () => answer(json({ content: '- **Name:** Kept' })));
    expect(screen.getByText('Kept (ops)')).toBeInTheDocument();
  });

  it('shares a workspace cooldown across agents and retries on a later identity poll', async () => {
    vi.useFakeTimers();
    try {
      const baseFetch = globalThis.fetch;
      let limited = true;
      globalThis.fetch = vi.fn((url, init) => limited && String(url).startsWith('/api/workspace/identity')
        ? Promise.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '90' } }))
        : baseFetch(url, init));
      render(<SessionProvider><Labels /><Refresh /></SessionProvider>);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(identityReads()).toHaveLength(1);
      limited = false;
      hoisted.sessions.push({ key: 'agent:other:main' });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(identityReads()).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(identityReads()).toHaveLength(3);
      expect(screen.getByText('Workspace Ops (ops)')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('prefers the gateway agents.list identity over a workspace file', async () => {
    hoisted.gatewayNames = { ops: 'Gateway Ops' };

    render(<SessionProvider><Labels /></SessionProvider>);

    await waitFor(() => expect(screen.getByText('Gateway Ops (ops)')).toBeInTheDocument());
    expect(identityReads()).toHaveLength(0);
  });

  it('clears a stale workspace name when the identity file becomes a 404', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      render(<SessionProvider><Labels /></SessionProvider>);
      await waitFor(() => expect(screen.getByText('Workspace Ops (ops)')).toBeInTheDocument());

      hoisted.workspaceStatus = 404;
      await act(async () => {
        vi.advanceTimersByTime(5 * 60_000 + 1_000);
      });

      await waitFor(() => expect(screen.getByText('ops')).toBeInTheDocument());
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries an aborted identity read immediately after a sessions change', async () => {
    const baseFetch = globalThis.fetch;
    let identityCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/workspace/identity')) {
        identityCalls += 1;
        if (identityCalls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          });
        }
        return json({ ok: true, content: '- **Name:** Retried' });
      }
      return baseFetch(input as RequestInfo, init);
    }) as typeof globalThis.fetch;

    render(<SessionProvider><Labels /><Refresh /></SessionProvider>);
    await waitFor(() => expect(identityCalls).toBe(1));

    // Force a changed session list so the identity effect re-runs and aborts the
    // pending read. An aborted read must not stamp the retry window; the new
    // effect run should fetch immediately.
    hoisted.sessions = [{ key: 'agent:ops:main' }, { key: 'agent:ops2:main' }];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    await waitFor(() => expect(screen.getByText('Retried (ops)')).toBeInTheDocument());
    expect(identityCalls).toBeGreaterThan(1);
  });

  it('retries a failed workspace read after the retry window', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      hoisted.workspaceStatus = 500;
      render(<SessionProvider><Labels /></SessionProvider>);
      await waitFor(() => expect(screen.getByText('ops')).toBeInTheDocument());

      hoisted.workspaceStatus = 200;
      hoisted.workspaceName = 'New Ops';
      await act(async () => {
        vi.advanceTimersByTime(60_000 + 1_000);
      });

      await waitFor(() => expect(screen.getByText('New Ops (ops)')).toBeInTheDocument());
    } finally {
      vi.useRealTimers();
    }
  });
});
