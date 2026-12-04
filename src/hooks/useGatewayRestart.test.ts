import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGatewayRestart } from './useGatewayRestart';

describe('useGatewayRestart', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function answerWith(body: unknown, ok = true) {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok, json: async () => body });
  }

  it('says the gateway restarted, and tells the caller to reconnect now', async () => {
    answerWith({ ok: true, output: 'Gateway restarted successfully' });
    const onRestarted = vi.fn();
    const { result } = renderHook(() => useGatewayRestart({ onRestarted }));

    await act(async () => {
      await result.current.confirmGatewayRestart();
    });

    expect(onRestarted).toHaveBeenCalledTimes(1);
    expect(result.current.gatewayRestarting).toBe(false);
    expect(result.current.gatewayRestartNotice).toEqual({ ok: true, message: 'Gateway restarted successfully' });
  });

  it('does not ask for a reconnect when the restart fails', async () => {
    answerWith({ ok: false, output: 'Gateway restarted but not running' }, false);
    const onRestarted = vi.fn();
    const { result } = renderHook(() => useGatewayRestart({ onRestarted }));

    await act(async () => {
      await result.current.confirmGatewayRestart();
    });

    expect(onRestarted).not.toHaveBeenCalled();
    expect(result.current.gatewayRestartNotice).toEqual({ ok: false, message: 'Gateway restarted but not running' });
  });

  it('does not ask for a reconnect when the request itself fails', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Failed to fetch'));
    const onRestarted = vi.fn();
    const { result } = renderHook(() => useGatewayRestart({ onRestarted }));

    await act(async () => {
      await result.current.confirmGatewayRestart();
    });

    expect(onRestarted).not.toHaveBeenCalled();
    expect(result.current.gatewayRestartNotice).toEqual({ ok: false, message: 'Failed to fetch' });
  });

  it('restarts without a caller to tell', async () => {
    answerWith({ ok: true, output: 'Gateway restarted successfully' });
    const { result } = renderHook(() => useGatewayRestart());

    await act(async () => {
      await result.current.confirmGatewayRestart();
    });

    expect(result.current.gatewayRestartNotice?.ok).toBe(true);
  });
});
