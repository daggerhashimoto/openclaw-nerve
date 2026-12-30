import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { resetSkills, SKILLS_FRESH_MS, useSkills } from './useSkills';

type FetchResponse = {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
};

function jsonResponse(data: unknown, init: { ok?: boolean; status?: number } = {}): FetchResponse {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => data,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleSkill = (name: string) => ({
  name,
  description: `${name} description`,
  emoji: '🧪',
  eligible: true,
  disabled: false,
  blockedByAllowlist: false,
  source: 'workspace',
  bundled: false,
});

const useSkillsWithAgent = useSkills as unknown as (agentId: string) => ReturnType<typeof useSkills>;

describe('useSkills', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    resetSkills();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('requests the scoped skills endpoint for the active agent', async () => {
    globalThis.fetch = vi.fn(() => Promise.resolve(jsonResponse({
      ok: true,
      skills: [sampleSkill('research-skill')],
    }))) as typeof globalThis.fetch;

    const { result } = renderHook(() => useSkillsWithAgent('research'));

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/skills?agentId=research', expect.any(Object));
    });

    await waitFor(() => {
      expect(result.current.skills.map((skill) => skill.name)).toEqual(['research-skill']);
    });
  });

  it('refreshes on agent changes and ignores stale responses from the previous agent', async () => {
    const alphaLoad = deferred<FetchResponse>();
    const bravoLoad = deferred<FetchResponse>();

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/skills?agentId=alpha') return alphaLoad.promise;
      if (url === '/api/skills?agentId=bravo') return bravoLoad.promise;
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    const { result, rerender } = renderHook(
      ({ agentId }) => useSkillsWithAgent(agentId),
      { initialProps: { agentId: 'alpha' } },
    );

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/skills?agentId=alpha', expect.any(Object));
    });

    rerender({ agentId: 'bravo' });

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/skills?agentId=bravo', expect.any(Object));
    });

    await act(async () => {
      bravoLoad.resolve(jsonResponse({ ok: true, skills: [sampleSkill('bravo-skill')] }));
    });

    await waitFor(() => {
      expect(result.current.skills.map((skill) => skill.name)).toEqual(['bravo-skill']);
      expect(result.current.error).toBeNull();
    });

    await act(async () => {
      alphaLoad.resolve(jsonResponse({ ok: true, skills: [sampleSkill('alpha-skill')] }));
    });

    await waitFor(() => {
      expect(result.current.skills.map((skill) => skill.name)).toEqual(['bravo-skill']);
    });
  });

  /** The answers to come, one per read. */
  function answers(...lists: string[][]) {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, skills: (lists.shift() ?? []).map(sampleSkill) })));
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    return fetchMock;
  }
  const names = (result: { current: ReturnType<typeof useSkills> }) => result.current.skills.map((skill) => skill.name);

  it('reads again at most once a minute, with the old list on screen meanwhile', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const fetchMock = answers(['one'], ['one', 'two']);
    const { result } = renderHook(() => useSkills('alpha'));
    expect(result.current.known).toBe(false);
    await waitFor(() => expect(names(result)).toEqual(['one']));
    act(() => result.current.readAgain());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + SKILLS_FRESH_MS);
    act(() => result.current.readAgain());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(names(result)).toEqual(['one']);
    await waitFor(() => expect(names(result)).toEqual(['one', 'two']));
  });

  it('keeps each agent’s list, and asks for nothing while nobody looks', async () => {
    const fetchMock = answers(['of alpha'], ['of bravo']);
    const { result, rerender } = renderHook(({ agent, active }) => useSkills(agent, { active }), { initialProps: { agent: 'alpha', active: false } });
    expect(fetchMock).not.toHaveBeenCalled();
    rerender({ agent: 'alpha', active: true });
    await waitFor(() => expect(names(result)).toEqual(['of alpha']));
    rerender({ agent: 'bravo', active: true });
    expect(names(result)).toEqual([]);
    await waitFor(() => expect(names(result)).toEqual(['of bravo']));
    rerender({ agent: 'alpha', active: true });
    expect(names(result)).toEqual(['of alpha']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the list when a later read fails, and says why', async () => {
    const fetchMock = answers(['one']);
    const { result } = renderHook(() => useSkills('alpha'));
    await waitFor(() => expect(names(result)).toEqual(['one']));
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: false, error: 'openclaw is busy' }, { ok: false, status: 500 }));
    await act(async () => { await result.current.refresh(); });
    expect(result.current).toMatchObject({ known: true, error: 'openclaw is busy' });
    expect(names(result)).toEqual(['one']);
  });

  it('shows everybody the list that one of them read', async () => {
    const fetchMock = answers(['one'], ['one', 'two']);
    const waiting = renderHook(({ active }) => useSkills('alpha', { active }), { initialProps: { active: false } });
    const other = renderHook(() => useSkills('bravo', { active: false }));
    const config = renderHook(() => useSkills('alpha'));
    await waitFor(() => expect(names(config.result)).toEqual(['one']));
    expect(names(waiting.result)).toEqual(['one']);
    waiting.rerender({ active: true });
    expect(waiting.result.current).toMatchObject({ known: true, isLoading: false, error: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await config.result.current.refresh(); });
    expect(names(waiting.result)).toEqual(['one', 'two']);
    expect(other.result.current.known).toBe(false);
  });

  it('drops the error of a failed read once somebody else has a newer list', async () => {
    const fetchMock = answers(['one']);
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: false, error: 'openclaw is busy' }, { ok: false, status: 500 }));
    const failed = renderHook(() => useSkills('alpha'));
    await waitFor(() => expect(failed.result.current.error).toBe('openclaw is busy'));
    const later = renderHook(() => useSkills('alpha'));
    await waitFor(() => expect(names(later.result)).toEqual(['one']));
    expect(failed.result.current).toMatchObject({ known: true, error: null });
    expect(names(failed.result)).toEqual(['one']);
  });

  it('keeps the list that was asked for last when an earlier answer comes after it', async () => {
    const slow = deferred<FetchResponse>();
    const fetchMock = answers(['old', 'new']);
    fetchMock.mockReturnValueOnce(slow.promise as ReturnType<typeof fetchMock>);
    const first = renderHook(() => useSkills('alpha'));
    const second = renderHook(() => useSkills('alpha'));
    await waitFor(() => expect(names(second.result)).toEqual(['old', 'new']));
    await act(async () => { slow.resolve(jsonResponse({ ok: true, skills: [sampleSkill('old')] })); });
    expect(first.result.current).toMatchObject({ isLoading: false, error: null });
    for (const { result } of [first, second]) expect(names(result)).toEqual(['old', 'new']);
  });

  it('is not left loading by a read that another agent cut short', async () => {
    const fetchMock = answers(['of alpha']);
    fetchMock.mockReturnValueOnce(new Promise(() => {}) as ReturnType<typeof fetchMock>);
    const { result, rerender } = renderHook(({ agent, active }) => useSkills(agent, { active }), { initialProps: { agent: 'alpha', active: true } });
    expect(result.current.isLoading).toBe(true);
    rerender({ agent: 'bravo', active: false });
    const config = renderHook(() => useSkills('alpha'));
    await waitFor(() => expect(names(config.result)).toEqual(['of alpha']));
    rerender({ agent: 'alpha', active: true });
    expect(result.current).toMatchObject({ known: true, isLoading: false });
    expect(names(result)).toEqual(['of alpha']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
