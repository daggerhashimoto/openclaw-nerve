/** A component can ask whether this connection's Gateway listed one optional method. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import { GatewayProvider, saveConfig, useGateway, useGatewayMethod } from './GatewayContext';

const { wsMock } = vi.hoisted(() => ({
  wsMock: {
    methods: null as ReadonlySet<string> | null,
    state: 'connected',
    connect: vi.fn(async () => {}),
    rpc: vi.fn(async () => ({})),
  },
}));

vi.mock('@/hooks/useWebSocket', () => ({
  useWebSocket: () => ({
    connectionState: wsMock.state,
    connect: wsMock.connect,
    disconnect: vi.fn(),
    retryNow: vi.fn(),
    rpc: wsMock.rpc,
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
    wsMock.state = 'connected';
    wsMock.connect.mockReset().mockResolvedValue(undefined);
    wsMock.rpc.mockReset().mockResolvedValue({});
  });

  it('uses the existing root effort with no extra list read, then forgets it on disconnect', async () => {
    vi.useFakeTimers();
    try {
      wsMock.rpc.mockResolvedValue({ model: 'provider/default' });
      const { result, rerender } = renderHook(() => useGateway(), { wrapper: GatewayProvider });
      await act(async () => {
        result.current.reportSessions([{ key: 'agent:hermes:main', thinkingLevel: 'HIGH' }]);
        await vi.advanceTimersByTimeAsync(31_000);
      });
      expect(result.current.thinking).toBe('high');
      expect(result.current.model).toBe('provider/default');
      expect(wsMock.rpc).toHaveBeenCalledTimes(4);
      expect(wsMock.rpc).not.toHaveBeenCalledWith('sessions.list', expect.anything());
      // A dropped line keeps both; only another gateway or viewer, or a disconnect, takes them away.
      wsMock.state = 'reconnecting';
      rerender();
      expect(result.current.thinking).toBe('high');
      expect(result.current.model).toBe('provider/default');
      wsMock.state = 'disconnected';
      rerender();
      expect(result.current.thinking).toBe('--');
      expect(result.current.model).toBe('--');
    } finally {
      vi.useRealTimers();
    }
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

  it('saveConfig and GatewayProvider.connect survive localStorage quota or privacy errors', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    try {
      expect(() => saveConfig('ws://127.0.0.1:18789/ws', 'tok')).not.toThrow();

      const { result } = renderHook(() => useGateway(), { wrapper: GatewayProvider });
      await act(async () => {
        await result.current.connect('ws://127.0.0.1:18789/ws', 'tok');
      });

      expect(wsMock.connect).toHaveBeenCalledWith('ws://127.0.0.1:18789/ws', 'tok');
    } finally {
      setItemSpy.mockRestore();
    }
  });
});
