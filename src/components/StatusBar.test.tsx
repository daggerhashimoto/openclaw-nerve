import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { StatusBar } from './StatusBar';
import { resetSystemResourcesStore } from '@/features/system/systemResourcesStore';

vi.mock('./UpdateBadge', () => ({
  UpdateBadge: () => <span data-testid="update-badge" />,
}));

function renderStatusBar(props: Partial<ComponentProps<typeof StatusBar>> = {}) {
  return render(
    <StatusBar
      connectionState="connected"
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
    expect(screen.getByRole('status').querySelector('.lamp')).toBeNull();

    rerender(<StatusBar connectionState="reconnecting" />);
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting');
    expect(screen.getByRole('status').querySelector('.lamp')).toHaveAttribute('data-state', 'operator');

    rerender(<StatusBar connectionState="disconnected" />);
    expect(screen.getByRole('status')).toHaveTextContent('Disconnected');
    expect(screen.getByRole('status').querySelector('.lamp')).toHaveAttribute('data-state', 'error');
  });

  it('counts no agents and no chats: the top bar has them', () => {
    const { container } = renderStatusBar({ contextTokens: 48_000, contextLimit: 200_000 });
    expect(container.textContent).toBe('ConnectedContext24% of 200kv1.5.3');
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

  it('keeps the last heartbeat in the tooltip of the connection, and ages it every minute', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T20:00:00Z'));

    renderStatusBar({ lastHeartbeatAt: Date.now() - 5_000 });
    const connection = screen.getByRole('status');
    expect(connection).toHaveTextContent(/^Connected$/);
    expect(connection.title).toMatch(/^Last heartbeat just now, /);

    act(() => { vi.advanceTimersByTime(180_000); });
    expect(connection.title).toMatch(/^Last heartbeat 3m ago, /);
  });

  it('has no tooltip when the open chat never sent a heartbeat', () => {
    renderStatusBar();
    expect(screen.getByRole('status')).not.toHaveAttribute('title');
  });

  it('hides the heartbeat label for a non-finite timestamp without starting a timer', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');

    renderStatusBar({ lastHeartbeatAt: Number.NaN });

    expect(screen.getByRole('status')).not.toHaveAttribute('title');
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
      expect(readout).toHaveTextContent('CPU 23%RAM 61%Disk 48%');
      expect(fetchMock).toHaveBeenCalledWith('/api/system/resources?view=summary', expect.anything());
      expect(readout).toHaveClass('max-sm:hidden');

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
