import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchRoute = vi.hoisted(() => vi.fn());
vi.mock('@/lib/gatewayMethods', () => ({ fetchGatewayRoute: fetchRoute }));

const answer = (result: unknown) => ({ json: async () => ({ ok: true, result }) });
const jobs = { jobs: [{ id: 'one', name: 'Morning brief', enabled: true, schedule: { kind: 'cron', expr: '0 8 * * *' }, payload: { kind: 'agentTurn', message: 'x' } }] };

describe('useCronWords', () => {
  beforeEach(() => {
    vi.resetModules();
    fetchRoute.mockReset();
  });

  it('asks only once a chat holds a prompt of a cron, and says how often it runs', async () => {
    fetchRoute.mockResolvedValue(answer(jobs));
    const { useCronWords } = await import('./useCronWords');
    const { result, rerender } = renderHook(({ active }) => useCronWords(active), { initialProps: { active: false } });
    expect(fetchRoute).not.toHaveBeenCalled();
    rerender({ active: true });
    await waitFor(() => expect(result.current('one')).toBeTruthy());
    expect(result.current('another')).toBeUndefined();
    // The next chat goes by what was read
    renderHook(() => useCronWords(true));
    expect(fetchRoute).toHaveBeenCalledTimes(1);
  });

  it('says nothing when the list cannot be read', async () => {
    fetchRoute.mockRejectedValue(new Error('gone'));
    const { useCronWords } = await import('./useCronWords');
    const { result } = renderHook(() => useCronWords(true));
    await waitFor(() => expect(fetchRoute).toHaveBeenCalled());
    expect(result.current('one')).toBeUndefined();
  });
});
