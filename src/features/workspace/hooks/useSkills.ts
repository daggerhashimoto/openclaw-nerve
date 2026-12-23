/**
 * useSkills: the skills an agent has, and which of them work.
 *
 * Listing them can take the gateway 15 seconds, so nothing waits for it: a list that was read once stays
 * on screen while a newer one is on its way, also after another agent or another tab. It does not
 * update by itself. `readAgain` asks for a newer one, at most once a minute.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { fetchGatewayRoute, forgetGatewayRouteAnswer, gatewayRouteEpochNow, gatewayRouteUnsupportedNow, useGatewayRouteEpoch, useGatewayRouteUnsupported } from '@/lib/gatewayMethods';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';

const SKILLS_URL = '/api/skills';
/** A list is not read again sooner than this after the last one. */
export const SKILLS_FRESH_MS = 60_000;

export interface SkillMissing {
  bins?: string[];
  anyBins?: string[];
  env?: string[];
  config?: string[];
  os?: string[];
}

export interface Skill {
  name: string;
  description: string;
  emoji: string;
  eligible: boolean;
  disabled: boolean;
  blockedByAllowlist: boolean;
  source: string;
  bundled: boolean;
  homepage?: string;
  missing?: SkillMissing;
}

interface SkillsList {
  skills: Skill[];
  readAt: number;
  connection: number;
}

/** The last list of each agent, for as long as the page is open. */
const lists = new Map<string, SkillsList>();

/** Forget every list (tests). */
export function resetSkills(): void {
  lists.clear();
}

const NONE: Skill[] = [];

export function useSkills(agentId: string = 'main', { active = true }: { active?: boolean } = {}) {
  const [answer, setAnswer] = useState<{ agentId: string; list: SkillsList | null; error: string | null }>(
    () => ({ agentId, list: lists.get(agentId) ?? null, error: null }),
  );
  if (answer.agentId !== agentId) setAnswer({ agentId, list: lists.get(agentId) ?? null, error: null });
  const [loadingFor, setLoadingFor] = useState<string | null>(null);
  const requestRef = useRef<{ agentId: string; controller: AbortController } | null>(null);
  // The listing runs this host's OpenClaw CLI, so only the route can say there is none to run (and
  // the gateway has no skills.status either). It says so once per connection; nothing is asked after.
  const unavailable = useGatewayRouteUnsupported(SKILLS_URL);
  const connection = useGatewayRouteEpoch();

  const load = useCallback(async () => {
    if (gatewayRouteUnsupportedNow(SKILLS_URL) || requestRef.current?.agentId === agentId) return;
    requestRef.current?.controller.abort();
    const request = { agentId, controller: new AbortController() };
    requestRef.current = request;
    setLoadingFor(agentId);

    let result: Pick<typeof answer, 'error'> & { list?: SkillsList } = { error: null };
    try {
      const res = await fetchGatewayRoute(`${SKILLS_URL}?${new URLSearchParams({ agentId })}`, { signal: request.controller.signal });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; skills?: Skill[]; error?: string } | null;
      if (!isGatewayUnsupported(data)) {
        if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to fetch skills');
        result = { error: null, list: { skills: data.skills ?? [], readAt: Date.now(), connection: gatewayRouteEpochNow() } };
      }
    } catch (err) {
      result = { error: (err as Error).message };
    }
    if (request.controller.signal.aborted || requestRef.current !== request) return;
    requestRef.current = null;
    setLoadingFor(null);
    if (result.list) lists.set(agentId, result.list);
    setAnswer((now) => (now.agentId === agentId ? { agentId, list: result.list ?? now.list, error: result.error } : now));
  }, [agentId]);

  // Asks also after "not available": an OpenClaw CLI may be on this host by now. That drops the answer,
  // and the effect below reads once it is gone.
  const refresh = useCallback(async () => {
    if (gatewayRouteUnsupportedNow(SKILLS_URL)) {
      forgetGatewayRouteAnswer(SKILLS_URL);
      return;
    }
    await load();
  }, [load]);

  /** For somebody who opens the page: a newer list, unless this one is less than a minute old. */
  const readAgain = useCallback(() => {
    const list = lists.get(agentId);
    if (!list || Date.now() - list.readAt >= SKILLS_FRESH_MS) void refresh();
  }, [agentId, refresh]);

  useEffect(() => {
    if (!active || unavailable) return;
    const list = lists.get(agentId);
    if (!list) void load();
    else if (list.connection !== connection) readAgain();
  }, [active, agentId, connection, load, readAgain, unavailable]);

  // Another agent's list, or nobody to show it to
  useEffect(() => () => {
    requestRef.current?.controller.abort();
    requestRef.current = null;
  }, [agentId]);

  const list = answer.agentId === agentId && !unavailable ? answer.list : null;
  return {
    skills: list?.skills ?? NONE,
    /** A list was read, even an empty one. */
    known: list !== null,
    isLoading: loadingFor === agentId,
    error: answer.agentId === agentId ? answer.error : null,
    refresh,
    readAgain,
    unavailable,
  };
}
