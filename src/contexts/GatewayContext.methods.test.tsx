/** A component can ask whether this connection's Gateway listed one optional method. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { GatewayProvider, useGatewayMethod } from './GatewayContext';

const { wsMock } = vi.hoisted(() => ({
  wsMock: {
    methods: null as ReadonlySet<string> | null,
  },
}));

vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: () => ({
    connectionState: 'connected',
    connect: vi.fn(),
    disconnect: vi.fn(),
    retryNow: vi.fn(),
    rpc: vi.fn(async () => ({})),
    onEvent: { current: null },
    connectError: '',
    reconnectAttempt: 0,
    attachmentPolicy: null,
    methods: wsMock.methods,
  }),
}));

function Probe({ name }: { name: string }) {
  return <span>{useGatewayMethod(name) ? 'listed' : 'not listed'}</span>;
}

describe('useGatewayMethod', () => {
  beforeEach(() => {
    wsMock.methods = null;
  });

  it('is true only for a method this connection listed', () => {
    wsMock.methods = new Set(['chat.send', 'better-prompt.session.v1']);
    render(
      <GatewayProvider>
        <Probe name="better-prompt.session.v1" />
        <Probe name="chat.history" />
      </GatewayProvider>,
    );

    expect(screen.getByText('listed')).toBeInTheDocument();
    expect(screen.getByText('not listed')).toBeInTheDocument();
  });

  it('is false when the Gateway listed nothing, and outside the provider', () => {
    const { rerender } = render(
      <GatewayProvider>
        <Probe name="better-prompt.session.v1" />
      </GatewayProvider>,
    );
    expect(screen.getByText('not listed')).toBeInTheDocument();

    wsMock.methods = new Set(['better-prompt.session.v1']);
    rerender(
      <GatewayProvider>
        <Probe name="better-prompt.session.v1" />
      </GatewayProvider>,
    );
    expect(screen.getByText('listed')).toBeInTheDocument();

    render(<Probe name="better-prompt.session.v1" />);
    expect(screen.getByText('not listed')).toBeInTheDocument();
  });
});
