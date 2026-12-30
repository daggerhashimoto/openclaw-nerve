/**
 * useSkills: the skills an agent has, and which of them work.
 *
 * Listing them can take the gateway 15 seconds, so nothing waits for it: a list that was read once stays
 * on screen while a newer one is on its way, also after another agent or another tab. It does not
 * update by itself. `readAgain` asks for a newer one, at most once a minute.
 */

import { useState, useCallback, useEffect } from 'react';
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

interface SkillsAnswer {
  list?: SkillsList;
  error: string | null;
}

/** One request per agent at a time: every hook that asks for the same agent shares it. */
const inflight = new Map<string, Promise<SkillsAnswer>>();

function loadSkills(agentId: string): Promise<SkillsAnswer> {
  const existing = inflight.get(agentId);
  if (existing) return existing;
  const promise = (async (): Promise<SkillsAnswer> => {
    try {
      const res = await fetchGatewayRoute(`${SKILLS_URL}?${new URLSearchParams({ agentId })}`, {});
      const data = (await res.json().catch(() => null)) as { ok?: boolean; skills?: Skill[]; error?: string } | null;
      if (!isGatewayUnsupported(data)) {
        if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to fetch skills');
        const list = { skills: data.skills ?? [], readAt: Date.now(), connection: gatewayRouteEpochNow() };
        lists.set(agentId, list);
        return { error: null, list };
      }
      return { error: null };
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      inflight.delete(agentId);
    }
  })();
  inflight.set(agentId, promise);
  return promise;
}

/** Forget every list (tests). */
export function resetSkills(): void {
  lists.clear();
  inflight.clear();
}

const NONE: Skill[] = [];

export function useSkills(agentId: string = 'main', { active = true }: { active?: boolean } = {}) {
  const [answer, setAnswer] = useState<{ agentId: string; list: SkillsList | null; error: string | null }>(
    () => ({ agentId, list: lists.get(agentId) ?? null, error: null }),
  );
  if (answer.agentId !== agentId) setAnswer({ agentId, list: lists.get(agentId) ?? null, error: null });
  const [loadingFor, setLoadingFor] = useState<string | null>(null);
  // The listing runs this host's OpenClaw CLI, so only the route can say there is none to run (and
  // the gateway has no skills.status either). It says so once per connection; nothing is asked after.
  const unavailable = useGatewayRouteUnsupported(SKILLS_URL);
  const connection = useGatewayRouteEpoch();

  const load = useCallback(async () => {
    if (gatewayRouteUnsupportedNow(SKILLS_URL)) return;
    setLoadingFor(agentId);
    const result = await loadSkills(agentId);
    setLoadingFor((current) => current === agentId ? null : current);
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
    if (!list) queueMicrotask(() => { void load(); });
    else if (list.connection !== connection) queueMicrotask(() => { readAgain(); });
  }, [active, agentId, connection, load, readAgain, unavailable]);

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
