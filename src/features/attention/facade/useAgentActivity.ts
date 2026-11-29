/**
 * The facade's hours: GET /api/attention/activity for today, asked when the view shows and every
 * two minutes while it is on screen and the page is visible. The last good answer stays until a
 * new one lands; an answer that is not the route's shape is ignored, so the facade reads as no
 * data rather than as a quiet day.
 */

import { useEffect, useState } from 'react';
import type { AgentActivity } from './buildFacade';

export const ACTIVITY_URL = '/api/attention/activity';
export const ACTIVITY_POLL_MS = 2 * 60_000;

function parse(value: unknown): AgentActivity[] | null {
  const agents = (value as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(agents)) return null;
  const out: AgentActivity[] = [];
  for (const raw of agents) {
    const row = raw as { agentId?: unknown; hours?: unknown; coveredFrom?: unknown } | null;
    if (typeof row?.agentId !== 'string' || !Array.isArray(row.hours)) continue;
    out.push({
      agentId: row.agentId,
      hours: Array.from({ length: 24 }, (_, index) => {
        const count = (row.hours as unknown[])[index];
        return typeof count === 'number' && Number.isFinite(count) ? count : 0;
      }),
      coveredFrom: typeof row.coveredFrom === 'number' ? row.coveredFrom : null,
    });
  }
  return out;
}

export function useAgentActivity({ active, dayStart }: { active: boolean; dayStart: number }): AgentActivity[] | null {
  const [state, setState] = useState<{ dayStart: number; agents: AgentActivity[] } | null>(null);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    const ask = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      controller?.abort();
      controller = new AbortController();
      try {
        const res = await fetch(`${ACTIVITY_URL}?start=${dayStart}`, { signal: controller.signal });
        if (!res.ok) return;
        const agents = parse(await res.json());
        if (!cancelled && agents) setState({ dayStart, agents });
      } catch {
        // Quiet: the last answer stands, and with none every hour reads as no data.
      }
    };
    void ask();
    const timer = setInterval(() => { void ask(); }, ACTIVITY_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void ask();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      controller?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, dayStart]);

  // Yesterday's hours never stand for today.
  return state && state.dayStart === dayStart ? state.agents : null;
}
