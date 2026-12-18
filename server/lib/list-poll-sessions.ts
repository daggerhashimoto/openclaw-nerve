import { gatewayRpcCall } from './gateway-rpc.js';

export const POLL_SESSIONS_ACTIVE_MINUTES = 24 * 60;
export const POLL_SESSIONS_LIMIT = 200;
/** Pages of `sessions.list` a poller reads while it looks for a child: 10 pages of 200 sessions. */
export const POLL_SESSIONS_MAX_PAGES = 10;

export interface PollSessionSummary {
  key?: string;
  sessionKey?: string;
  label?: string;
  status?: string;
  error?: string;
  agentState?: string;
  busy?: boolean;
  processing?: boolean;
  hasActiveRun?: boolean;
  endedAt?: number;
  runId?: string;
  currentRunId?: string;
  latestRunId?: string;
}

/**
 * Read `sessions.list` for a poller: the sessions active in the last day, 200 to a page. A poller
 * that must not take a session missing from the first page for a gone one passes `found`: the
 * pages after the first are read while `found` says no and the gateway reports more.
 */
export async function listPollSessions<T = PollSessionSummary>(
  found?: (sessions: T[]) => boolean,
): Promise<T[]> {
  const sessions: T[] = [];
  let offset = 0;
  for (let page = 1; page <= POLL_SESSIONS_MAX_PAGES; page += 1) {
    const response = await gatewayRpcCall('sessions.list', {
      activeMinutes: POLL_SESSIONS_ACTIVE_MINUTES,
      limit: POLL_SESSIONS_LIMIT,
      ...(offset > 0 ? { offset } : {}),
    }) as { sessions?: T[]; hasMore?: unknown; nextOffset?: unknown } | null | undefined;
    if (Array.isArray(response?.sessions)) sessions.push(...response.sessions);
    if (!found || found(sessions) || response?.hasMore !== true || typeof response?.nextOffset !== 'number') break;
    offset = response.nextOffset;
  }
  return sessions;
}
