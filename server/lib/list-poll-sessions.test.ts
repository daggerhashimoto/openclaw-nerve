/** Tests for the shared poll session listing helper. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayRpcCall } from './gateway-rpc.js';
import {
  listPollSessions,
  POLL_SESSIONS_ACTIVE_MINUTES,
  POLL_SESSIONS_LIMIT,
  POLL_SESSIONS_MAX_PAGES,
  type PollSessionSummary,
} from './list-poll-sessions.js';

vi.mock('./gateway-rpc.js', () => ({
  gatewayRpcCall: vi.fn(),
}));

const mockedGatewayRpcCall = vi.mocked(gatewayRpcCall);

describe('listPollSessions', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('single-page mode (found omitted)', () => {
    it('calls sessions.list with activeMinutes and limit without an offset property', async () => {
      const page1: PollSessionSummary[] = [{ sessionKey: 'agent:main:subagent:1' }];
      mockedGatewayRpcCall.mockResolvedValueOnce({ sessions: page1 });

      const result = await listPollSessions();

      expect(result).toEqual(page1);
      expect(mockedGatewayRpcCall).toHaveBeenCalledTimes(1);
      expect(mockedGatewayRpcCall).toHaveBeenCalledWith('sessions.list', {
        activeMinutes: POLL_SESSIONS_ACTIVE_MINUTES,
        limit: POLL_SESSIONS_LIMIT,
      });
      const params = mockedGatewayRpcCall.mock.calls[0]?.[1] as Record<string, unknown>;
      expect('offset' in params).toBe(false);
    });

    it('does not request page 2 even when hasMore is true and nextOffset is provided', async () => {
      const page1: PollSessionSummary[] = [{ sessionKey: 'agent:main:subagent:1' }];
      mockedGatewayRpcCall.mockResolvedValueOnce({
        sessions: page1,
        hasMore: true,
        nextOffset: 200,
      });

      const result = await listPollSessions();

      expect(result).toEqual(page1);
      expect(mockedGatewayRpcCall).toHaveBeenCalledTimes(1);
    });

    it('returns an empty array when sessions is missing or not an array', async () => {
      mockedGatewayRpcCall
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ sessions: 'not-an-array' })
        .mockResolvedValueOnce(null);

      expect(await listPollSessions()).toEqual([]);
      expect(await listPollSessions()).toEqual([]);
      expect(await listPollSessions()).toEqual([]);
      expect(mockedGatewayRpcCall).toHaveBeenCalledTimes(3);
    });
  });

  describe('paginated mode (found provided)', () => {
    it('stops on page 1 when found returns true even if hasMore is true', async () => {
      const page1: PollSessionSummary[] = [{ sessionKey: 'agent:main:subagent:target' }];
      mockedGatewayRpcCall.mockResolvedValueOnce({
        sessions: page1,
        hasMore: true,
        nextOffset: 200,
      });

      const found = vi.fn((sessions: PollSessionSummary[]) => (
        sessions.some((s) => s.sessionKey === 'agent:main:subagent:target')
      ));

      const result = await listPollSessions(found);

      expect(result).toEqual(page1);
      expect(mockedGatewayRpcCall).toHaveBeenCalledTimes(1);
      expect(found).toHaveBeenCalledTimes(1);
      expect(found).toHaveBeenCalledWith(page1);
    });

    it('follows nextOffset across pages and passes accumulated sessions to found', async () => {
      const s1: PollSessionSummary = { sessionKey: 'agent:main:subagent:1' };
      const s2: PollSessionSummary = { sessionKey: 'agent:main:subagent:2' };
      const s3: PollSessionSummary = { sessionKey: 'agent:main:subagent:target' };

      mockedGatewayRpcCall
        .mockResolvedValueOnce({ sessions: [s1], hasMore: true, nextOffset: 200 })
        .mockResolvedValueOnce({ sessions: [s2], hasMore: true, nextOffset: 400 })
        .mockResolvedValueOnce({ sessions: [s3], hasMore: true, nextOffset: 600 });

      const seenCounts: number[] = [];
      const found = (sessions: PollSessionSummary[]) => {
        seenCounts.push(sessions.length);
        return sessions.some((s) => s.sessionKey === 'agent:main:subagent:target');
      };

      const result = await listPollSessions(found);

      expect(result).toEqual([s1, s2, s3]);
      expect(seenCounts).toEqual([1, 2, 3]);
      expect(mockedGatewayRpcCall).toHaveBeenCalledTimes(3);
      expect(mockedGatewayRpcCall).toHaveBeenNthCalledWith(1, 'sessions.list', {
        activeMinutes: POLL_SESSIONS_ACTIVE_MINUTES,
        limit: POLL_SESSIONS_LIMIT,
      });
      expect(mockedGatewayRpcCall).toHaveBeenNthCalledWith(2, 'sessions.list', {
        activeMinutes: POLL_SESSIONS_ACTIVE_MINUTES,
        limit: POLL_SESSIONS_LIMIT,
        offset: 200,
      });
      expect(mockedGatewayRpcCall).toHaveBeenNthCalledWith(3, 'sessions.list', {
        activeMinutes: POLL_SESSIONS_ACTIVE_MINUTES,
        limit: POLL_SESSIONS_LIMIT,
        offset: 400,
      });
    });

    it('stops when hasMore is not true', async () => {
      const s1: PollSessionSummary = { sessionKey: 'agent:main:subagent:1' };
      const s2: PollSessionSummary = { sessionKey: 'agent:main:subagent:2' };

      mockedGatewayRpcCall
        .mockResolvedValueOnce({ sessions: [s1], hasMore: true, nextOffset: 200 })
        .mockResolvedValueOnce({ sessions: [s2], hasMore: false, nextOffset: 400 });

      const result = await listPollSessions(() => false);

      expect(result).toEqual([s1, s2]);
      expect(mockedGatewayRpcCall).toHaveBeenCalledTimes(2);
    });

    it('stops when nextOffset is missing or non-numeric', async () => {
      const s1: PollSessionSummary = { sessionKey: 'agent:main:subagent:1' };
      const s2: PollSessionSummary = { sessionKey: 'agent:main:subagent:2' };

      mockedGatewayRpcCall.mockResolvedValueOnce({
        sessions: [s1],
        hasMore: true,
      });
      expect(await listPollSessions(() => false)).toEqual([s1]);
      expect(mockedGatewayRpcCall).toHaveBeenCalledTimes(1);

      mockedGatewayRpcCall.mockReset();
      mockedGatewayRpcCall.mockResolvedValueOnce({
        sessions: [s2],
        hasMore: true,
        nextOffset: '200',
      });
      expect(await listPollSessions(() => false)).toEqual([s2]);
      expect(mockedGatewayRpcCall).toHaveBeenCalledTimes(1);
    });

    it('respects POLL_SESSIONS_MAX_PAGES cap', async () => {
      mockedGatewayRpcCall.mockImplementation(async (_method, params) => {
        const offset = typeof (params as { offset?: unknown })?.offset === 'number'
          ? (params as { offset: number }).offset
          : 0;
        const pageIndex = offset / POLL_SESSIONS_LIMIT + 1;
        return {
          sessions: [{ sessionKey: `agent:main:subagent:p${pageIndex}` }],
          hasMore: true,
          nextOffset: offset + POLL_SESSIONS_LIMIT,
        };
      });

      const result = await listPollSessions(() => false);

      expect(mockedGatewayRpcCall).toHaveBeenCalledTimes(POLL_SESSIONS_MAX_PAGES);
      expect(result).toHaveLength(POLL_SESSIONS_MAX_PAGES);
      expect(result[0]).toEqual({ sessionKey: 'agent:main:subagent:p1' });
      expect(result[POLL_SESSIONS_MAX_PAGES - 1]).toEqual({
        sessionKey: `agent:main:subagent:p${POLL_SESSIONS_MAX_PAGES}`,
      });
    });
  });
});
