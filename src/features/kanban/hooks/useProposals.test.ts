import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProposals, type KanbanProposal } from './useProposals';

function proposal(id: string): KanbanProposal {
  return {
    id,
    type: 'create',
    payload: { title: id },
    proposedBy: 'agent:designer',
    proposedAt: 0,
    status: 'pending',
    version: 1,
  };
}

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
let answer: () => Response;

beforeEach(() => {
  answer = () => respond(200, { proposal: {}, task: {} });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) =>
    url.startsWith('/api/kanban/proposals?') ? respond(200, { proposals: [proposal('p-1'), proposal('p-2')] }) : answer(),
  );
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function loaded() {
  const hook = renderHook(() => useProposals());
  await waitFor(() => expect(hook.result.current.proposals).toHaveLength(2));
  return hook;
}

/** Runs an answer inside act and returns what it threw, so a failed answer cannot leave act open. */
async function failureOf(answerProposal: () => Promise<unknown>): Promise<string | null> {
  let message: string | null = null;
  await act(async () => {
    try {
      await answerProposal();
    } catch (err) {
      message = (err as Error).message;
    }
  });
  return message;
}

describe('useProposals answering', () => {
  it('reports initial failure, retries, and pauses while the page is hidden', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      fetchMock.mockResolvedValueOnce(respond(503, {}));
      const { result } = renderHook(() => useProposals());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.error).toBe('HTTP 503');
      visibility.mockReturnValue('hidden');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue('visible');
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(result.current.error).toBeNull();
      expect(result.current.pendingCount).toBe(2);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it('drops the row once the answer went through', async () => {
    const { result } = await loaded();

    await act(() => result.current.approveProposal('p-1'));

    expect(result.current.proposals.map((p) => p.id)).toEqual(['p-2']);
  });

  it('throws the server reason and keeps the row when the task is gone (404) or its column is (400)', async () => {
    const { result } = await loaded();

    answer = () => respond(404, { error: 'not_found', details: 'Task not found: fix-login' });
    expect(await failureOf(() => result.current.approveProposal('p-1'))).toBe('Task not found: fix-login');

    answer = () => respond(400, { error: 'validation_error', details: 'status: Unknown status "review"' });
    expect(await failureOf(() => result.current.approveProposal('p-1'))).toBe('status: Unknown status "review"');

    answer = () => respond(500, {});
    expect(await failureOf(() => result.current.rejectProposal('p-2'))).toBe('HTTP 500');

    expect(result.current.proposals.map((p) => p.id)).toEqual(['p-1', 'p-2']);
  });

  it('drops the row without an error when the proposal was already handled elsewhere (409)', async () => {
    const { result } = await loaded();
    answer = () => respond(409, { error: 'already_resolved', proposal: { id: 'p-1', status: 'approved' } });

    expect(await failureOf(() => result.current.approveProposal('p-1'))).toBeNull();
    expect(result.current.proposals.map((p) => p.id)).toEqual(['p-2']);

    expect(await failureOf(() => result.current.rejectProposal('p-2'))).toBeNull();
    expect(result.current.proposals).toEqual([]);
  });
});
