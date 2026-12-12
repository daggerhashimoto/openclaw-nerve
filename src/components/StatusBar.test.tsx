import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { StatusBar } from './StatusBar';
import { resetSystemResourcesStore } from '@/features/system/systemResourcesStore';

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => ({}),
}));

vi.mock('./UpdateBadge', () => ({
  UpdateBadge: () => <span data-testid="update-badge" />,
}));

function renderStatusBar(props: Partial<ComponentProps<typeof StatusBar>> = {}) {
  return render(
    <StatusBar
      connectionState="connected"
      sessionCount={2}
      {...props}
    />,
  );
}

describe('StatusBar', () => {
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '1.5.3');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the version and draws no decorative activity line', () => {
    renderStatusBar({ performanceMode: true });

    expect(screen.queryByRole('img', { name: 'Gateway activity' })).not.toBeInTheDocument();
    expect(screen.getByText('v1.5.3')).toBeInTheDocument();
  });

  it('reports the connection state in words', () => {
    const { rerender } = renderStatusBar();
    expect(screen.getByRole('status')).toHaveTextContent('Connected');
    expect(screen.getByRole('status').querySelector('.pane')).toBeNull();

    rerender(<StatusBar connectionState="reconnecting" sessionCount={2} />);
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting');
    expect(screen.getByRole('status').querySelector('.pane')).toHaveAttribute('data-state', 'operator');

    rerender(<StatusBar connectionState="disconnected" sessionCount={2} />);
    expect(screen.getByRole('status')).toHaveTextContent('Disconnected');
    expect(screen.getByRole('status').querySelector('.pane')).toHaveAttribute('data-state', 'error');
  });

  it('falls back to the bare session count without session details', () => {
    const { container } = renderStatusBar();

    expect(screen.getByTitle('2 sessions')).toBeInTheDocument();
    expect(container.querySelector('.pane-strip')).toBeNull();
  });

  it('names what is running and waiting without drawing a strip of its own', () => {
    const sessions = [
      { sessionKey: 'agent:main:main' },
      { sessionKey: 'agent:main:subagent:scan' },
      { sessionKey: 'agent:patch:main' },
      { sessionKey: 'agent:auto:cron:nightly' },
      { key: 'agent:review:main', status: 'running' },
    ];
    const { container } = renderStatusBar({
      sessionCount: sessions.length,
      sessions,
      busyState: { 'agent:main:main': true },
      unreadSessions: { 'agent:patch:main': true },
    });

    expect(container.querySelector('.pane-strip')).toBeNull();
    expect(screen.getByTitle('5 sessions: 1 unread, 2 running')).toBeInTheDocument();
  });

  it('omits zero clauses from the session summary', () => {
    renderStatusBar({
      sessionCount: 1,
      sessions: [{ sessionKey: 'agent:main:main' }],
      busyState: {},
      unreadSessions: { 'agent:main:main': true },
    });

    expect(screen.getByTitle('1 session: 1 unread')).toBeInTheDocument();
    expect(screen.queryByText(/running/)).not.toBeInTheDocument();
  });

  it('hides unknown context but exposes a reported zero to screen readers', () => {
    const { rerender } = renderStatusBar({ contextLimit: 200_000 });
    expect(screen.queryByRole('meter')).not.toBeInTheDocument();
    expect(screen.queryByText('Context')).not.toBeInTheDocument();

    rerender(<StatusBar connectionState="connected" sessionCount={2} contextTokens={0} contextLimit={200_000} />);
    expect(screen.getByRole('meter', { name: 'Context' })).toHaveAttribute('aria-valuenow', '0');
    expect(screen.getByText('0% of 200k')).toBeInTheDocument();
  });

  it('shows the context meter as a percentage of the window', () => {
    renderStatusBar({ contextTokens: 122_000, contextLimit: 200_000 });

    expect(screen.getByText('Context')).toBeInTheDocument();
    expect(screen.getByText('61% of 200k')).toBeInTheDocument();
  });

  it('shows the open session heartbeat and ages it every minute', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T20:00:00Z'));

    const lastHeartbeatAt = new Date('2026-11-24T19:40:00Z').getTime();
    renderStatusBar({ lastHeartbeatAt });

    const heartbeat = screen.getByText('last heartbeat 20m ago');
    expect(heartbeat).toBeInTheDocument();
    expect(heartbeat).toHaveAttribute('title', new Date(lastHeartbeatAt).toLocaleString());

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(screen.getByText('last heartbeat 21m ago')).toBeInTheDocument();
  });

  it('ages the heartbeat in performance mode', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T20:00:00Z'));

    renderStatusBar({
      lastHeartbeatAt: new Date('2026-11-24T19:40:00Z').getTime(),
      performanceMode: true,
    });

    expect(screen.getByText('last heartbeat 20m ago')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(screen.getByText('last heartbeat 21m ago')).toBeInTheDocument();
  });

  it('hides the heartbeat item below the sm breakpoint', () => {
    renderStatusBar({ lastHeartbeatAt: Date.now() });

    expect(screen.getByText(/last heartbeat/)).toHaveClass('hidden', 'shrink-0', 'sm:inline-flex');
  });

  it('keeps the heartbeat out of the live region inside its own separator wrapper', () => {
    renderStatusBar({ lastHeartbeatAt: Date.now() - 5_000 });

    const heartbeat = screen.getByText(/last heartbeat/);
    const separator = heartbeat.querySelector('[aria-hidden="true"]');
    expect(separator).not.toBeNull();
    expect(separator).toHaveClass('h-3.5', 'w-px');
    expect(heartbeat.closest('[aria-live]')).toBeNull();
  });

  it('shows just now for a fresh heartbeat', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T20:00:00Z'));

    renderStatusBar({ lastHeartbeatAt: Date.now() - 5_000 });

    expect(screen.getByText('last heartbeat just now')).toBeInTheDocument();
  });

  it('hides the heartbeat label when the open session has none', () => {
    renderStatusBar();

    expect(screen.queryByText(/last heartbeat/)).not.toBeInTheDocument();
  });

  it('hides the heartbeat label for a non-finite timestamp without starting a timer', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');

    renderStatusBar({ lastHeartbeatAt: Number.NaN });

    expect(screen.queryByText(/last heartbeat/)).not.toBeInTheDocument();
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it('clears the heartbeat interval on unmount', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');

    const { unmount } = renderStatusBar({ lastHeartbeatAt: Date.now() - 5_000 });
    const intervalId = setIntervalSpy.mock.results[0]?.value;
    unmount();

    expect(intervalId).toBeDefined();
    expect(clearIntervalSpy).toHaveBeenCalledWith(intervalId);
  });

  it('excludes ask_user-blocked awaitingSessions from running and unread counts (F15)', () => {
    const sessions = [
      { key: 'agent:kim:main', hasActiveRun: true },
      { key: 'agent:linus:main', hasActiveRun: true },
    ];
    const { unmount } = renderStatusBar({
      sessionCount: 2,
      sessions,
      busyState: {},
      unreadSessions: {},
      agentStatus: {},
      awaitingSessions: new Set(['agent:kim:main']),
    });
    expect(screen.getByTitle(/2 sessions/)).toHaveAttribute('title', '2 sessions: 1 running');
    unmount();

    renderStatusBar({
      sessionCount: 2,
      sessions,
      busyState: {},
      unreadSessions: {},
      agentStatus: {},
      awaitingSessions: { 'agent:kim:main': true },
    });
    expect(screen.getByTitle(/2 sessions/)).toHaveAttribute('title', '2 sessions: 1 running');
  });

  describe('host readout', () => {
    afterEach(() => {
      resetSystemResourcesStore();
    });

    function stubSummary(summary: Record<string, unknown>) {
      const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => summary }) as Response);
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    it('draws nothing and asks the host for nothing while the toggle is off', async () => {
      const fetchMock = stubSummary({ sampledAt: 1, cpuPercent: 23, memoryPercent: 61, disk: { mount: '/', percent: 48 } });

      renderStatusBar({ onOpenResources: vi.fn() });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

      expect(screen.queryByRole('button', { name: /System resources/ })).not.toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('shows CPU, RAM and Disk when the toggle is on, and a click opens the host details', async () => {
      const fetchMock = stubSummary({ sampledAt: 1, cpuPercent: 23, memoryPercent: 61, disk: { mount: '/', percent: 48 } });
      const onOpenResources = vi.fn();

      renderStatusBar({ showResources: true, onOpenResources });

      const readout = await screen.findByRole('button', { name: /System resources/ });
      expect(readout).toHaveTextContent('CPU 23%·RAM 61%·Disk 48%');
      expect(fetchMock).toHaveBeenCalledWith('/api/system/resources?view=summary', expect.anything());
      expect(readout.parentElement).toHaveClass('hidden', 'sm:inline-flex');

      fireEvent.click(readout);
      expect(onOpenResources).toHaveBeenCalledTimes(1);
    });

    it('stops asking once the toggle goes off', async () => {
      const fetchMock = stubSummary({ sampledAt: 1, cpuPercent: 23, memoryPercent: 61, disk: null });
      const { rerender } = renderStatusBar({ showResources: true, onOpenResources: vi.fn() });
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      rerender(<StatusBar connectionState="connected" sessionCount={2} showResources={false} onOpenResources={vi.fn()} />);

      expect(screen.queryByRole('button', { name: /System resources/ })).not.toBeInTheDocument();
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
