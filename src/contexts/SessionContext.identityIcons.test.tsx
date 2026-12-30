import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';

const hoisted = vi.hoisted(() => ({
  connectionState: 'connected' as string,
  connectionEpoch: 1,
  canProxyAvatars: true,
  roster: null as Promise<void> | null,
  rosterAgents: [
    { id: 'ada', identity: { name: 'Ada', textAvatar: '🦊' } },
    { id: 'bruno', identity: { name: 'Bruno', avatar: '/avatar/bruno' } },
  ] as unknown[],
}));

const rpcMock = vi.hoisted(() => vi.fn(async (method: string) => {
  if (method === 'agents.list') {
    if (hoisted.roster) await hoisted.roster;
    return { agents: [...hoisted.rosterAgents] };
  }
  if (method === 'sessions.list') return { sessions: [{ key: 'agent:ada:main' }] };
  return {};
}));

vi.mock('./GatewayContext', () => ({
  useGateway: () => ({
    connectionState: hoisted.connectionState,
    connectionEpoch: hoisted.connectionEpoch,
    canProxyAvatars: hoisted.canProxyAvatars,
    rpc: rpcMock,
    subscribe: () => () => {},
  }),
}));

vi.mock('./SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false }),
}));

import { GatewayRequestError } from '@/lib/gatewayRequestError';
import { SessionProvider, useSessionContext } from './SessionContext';
import { AgentKey } from '@/components/ui/AgentKey';
import { useAgentIdentityIcon } from '@/features/identity/agentIdentity';

function Faces() {
  const { removeAgent } = useSessionContext();
  const ada = useAgentIdentityIcon('ada');
  const bruno = useAgentIdentityIcon('bruno');
  const oskar = useAgentIdentityIcon('oskar');
  return (
    <div>
      <button onClick={() => void removeAgent('ada', { deleteFiles: false })}>Remove Ada</button>
      <span data-testid="ada-icon">{ada?.emoji ?? ada?.avatarUrl ?? 'none'}</span>
      <span data-testid="bruno-icon">{bruno?.emoji ?? bruno?.avatarUrl ?? 'none'}</span>
      <span data-testid="oskar-icon">{oskar?.emoji ?? oskar?.avatarUrl ?? 'none'}</span>
      <AgentKey name="Ada" letters="A" agentId="ada" />
    </div>
  );
}

describe('SessionContext identity icons', () => {
  beforeEach(() => {
    hoisted.connectionState = 'connected';
    hoisted.roster = null;
    hoisted.canProxyAvatars = true;
    hoisted.rosterAgents = [
      { id: 'ada', identity: { name: 'Ada', textAvatar: '🦊' } },
      { id: 'bruno', identity: { name: 'Bruno', avatar: '/avatar/bruno' } },
    ];
    vi.clearAllMocks();

    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof globalThis.fetch;
  });

  it('shows the gateway emoji and proxied avatar once the roster lands', async () => {
    render(<SessionProvider><Faces /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('ada-icon')).toHaveTextContent('🦊'));
    expect(screen.getByTestId('bruno-icon')).toHaveTextContent('/api/agent-avatar?path=%2Favatar%2Fbruno');
    expect(screen.getByTestId('oskar-icon')).toHaveTextContent('none');
    await waitFor(() => expect(screen.getByTestId('ada-icon')).toHaveTextContent('🦊'));
  });

  it('replaces and removes icons when the roster changes', async () => {
    const view = render(<SessionProvider><Faces /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('ada-icon')).toHaveTextContent('🦊'));
    hoisted.rosterAgents = [
      { id: 'ada', identity: { name: 'Ada', textAvatar: '🪷' } },
    ];
    hoisted.connectionEpoch += 1;
    await act(async () => view.rerender(<SessionProvider><Faces /></SessionProvider>));
    await waitFor(() => expect(screen.getByTestId('ada-icon')).toHaveTextContent('🪷'));
    expect(screen.getByTestId('bruno-icon')).toHaveTextContent('none');
  });

  it('keeps last-known icons across a reconnecting line and clears them on refusal', async () => {
    const view = render(<SessionProvider><Faces /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('ada-icon')).toHaveTextContent('🦊'));
    hoisted.connectionState = 'reconnecting';
    await act(async () => view.rerender(<SessionProvider><Faces /></SessionProvider>));
    expect(screen.getByTestId('ada-icon')).toHaveTextContent('🦊');

    hoisted.connectionState = 'connected';
    hoisted.connectionEpoch += 1;
    rpcMock.mockRejectedValueOnce(new GatewayRequestError('agents.list is not allowed', 'METHOD_FORBIDDEN'));
    await act(async () => view.rerender(<SessionProvider><Faces /></SessionProvider>));
    await waitFor(() => expect(screen.getByTestId('ada-icon')).toHaveTextContent('none'));
  });

  it('clears icons on an explicit switch and skips proxy paths on another gateway', async () => {
    const view = render(<SessionProvider><Faces /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('bruno-icon')).toHaveTextContent('/api/agent-avatar'));
    hoisted.connectionState = 'connecting';
    hoisted.canProxyAvatars = false;
    view.rerender(<SessionProvider><Faces /></SessionProvider>);
    expect(screen.getByTestId('ada-icon')).toHaveTextContent('none');
    expect(screen.getByTestId('bruno-icon')).toHaveTextContent('none');
    hoisted.connectionState = 'connected';
    hoisted.connectionEpoch += 1;
    view.rerender(<SessionProvider><Faces /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('ada-icon')).toHaveTextContent('🦊'));
    expect(screen.getByTestId('bruno-icon')).toHaveTextContent('none');
  });

  it('removes the deleted agent icon before a new roster arrives', async () => {
    render(<SessionProvider><Faces /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('ada-icon')).toHaveTextContent('🦊'));
    hoisted.roster = new Promise<void>(() => {});
    await act(async () => screen.getByText('Remove Ada').click());
    await waitFor(() => expect(screen.getByTestId('ada-icon')).toHaveTextContent('none'));
    expect(screen.getByTestId('bruno-icon')).toHaveTextContent('/api/agent-avatar');
  });

  it('refuses unsafe identity art and falls back to letters', async () => {
    hoisted.rosterAgents = [
      { id: 'ada', identity: { name: 'Ada', textAvatar: ' javascript:alert(1) ' } },
      { id: 'bruno', identity: { name: 'Bruno', avatar: 'https://tracker.example/pixel' } },
      { id: 'oskar', identity: { textAvatar: '🌟' } },
    ];
    render(<SessionProvider><Faces /></SessionProvider>);
    await waitFor(() => expect(screen.getByTestId('oskar-icon')).toHaveTextContent('🌟'));
    expect(screen.getByTestId('ada-icon')).toHaveTextContent('none');
    expect(screen.getByTestId('bruno-icon')).toHaveTextContent('none');
    await waitFor(() => expect(screen.getByRole('img', { name: 'Ada' })).toHaveTextContent('A'));
  });
});
