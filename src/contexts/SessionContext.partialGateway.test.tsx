/**
 * An agent's identity file on a gateway that cannot hand out the agent's files (a typed 501): read
 * once, taken as a miss, and not asked again when the session list changes or the identity poll runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { forgetGatewayRouteAnswers } from '@/lib/gatewayMethods';

const hoisted = vi.hoisted(() => ({
  sessions: [{ key: 'agent:ops:main' }] as Array<{ key: string }>,
}));

const rpcMock = vi.hoisted(() => vi.fn(async (method: string) => {
  if (method === 'sessions.list') return { sessions: [...hoisted.sessions] };
  if (method === 'agents.list') return { agents: [] };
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
  const { sessions, agentName, refreshSessions } = useSessionContext();
  return (
    <div>
      {sessions.map((session) => <span key={session.key}>{getSessionDisplayLabel(session, agentName)}</span>)}
      <button type="button" onClick={() => void refreshSessions()}>Refresh</button>
    </div>
  );
}

describe('SessionContext identity on a gateway without the agent files', () => {
  let identityCalls = 0;

  beforeEach(() => {
    identityCalls = 0;
    hoisted.sessions = [{ key: 'agent:ops:main' }];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/server-info') return Response.json({ agentName: 'Kim', defaultAgentWorkspaceRoot: '/srv' });
      if (url.startsWith('/api/sessions/hidden')) return Response.json({ ok: true, sessions: [] });
      if (url.startsWith('/api/workspace/identity')) {
        identityCalls += 1;
        return Response.json(
          { ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.', missing: 'agents.files.get' },
          { status: 501 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));
  });

  afterEach(() => {
    forgetGatewayRouteAnswers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reads the identity once and keeps the plain label through list changes and past the retry window', async () => {
    render(<SessionProvider><Labels /></SessionProvider>);
    await waitFor(() => expect(identityCalls).toBe(1));
    await waitFor(() => expect(screen.getByText('ops')).toBeInTheDocument());

    // A changed list re-runs the identity read; past the retry window the miss is due again
    const listReads = () => rpcMock.mock.calls.filter(([method]) => method === 'sessions.list').length;
    let before = listReads();
    hoisted.sessions = [{ key: 'agent:ops:main' }, { key: 'agent:ops:subagent:a' }];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
    before = listReads();
    hoisted.sessions = [{ key: 'agent:ops:main' }];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

    expect(identityCalls).toBe(1);
    expect(screen.getByText('ops')).toBeInTheDocument();
  });
});
