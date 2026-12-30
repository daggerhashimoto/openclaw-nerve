/**
 * useSkills: the skills an agent has, and which of them work.
 *
 * Listing them can take the gateway 15 seconds, so nothing waits for it: a list that was read once stays
 * on screen while a newer one is on its way, also after another agent or another tab. It does not
 * update by itself. `readAgain` asks for a newer one, at most once a minute. Everybody who shows an
 * agent's skills shows the same list, whoever read it.
 */

import { useState, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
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

/** The agent can use it as things are: nothing is missing, and nobody turned it off or keeps it from the agent. */
export function isSkillReady(skill: Skill): boolean {
  return skill.eligible && !skill.disabled && !skill.blockedByAllowlist;
}

interface SkillsList {
  skills: Skill[];
  readAt: number;
  connection: number;
  /** Which read it came from, counted by when they were asked. */
  asked: number;
}

/** The last list of each agent, for as long as the page is open. */
const lists = new Map<string, SkillsList>();
const listeners = new Set<() => void>();
let reads = 0;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** An answer that was asked for before the one on screen is older news, however late it comes. */
function keep(agentId: string, list: SkillsList): void {
  if ((lists.get(agentId)?.asked ?? 0) > list.asked) return;
  lists.set(agentId, list);
  for (const listener of listeners) listener();
}

/** Forget every list (tests). */
export function resetSkills(): void {
  lists.clear();
}

const NONE: Skill[] = [];

export function useSkills(agentId: string = 'main', { active = true }: { active?: boolean } = {}) {
  const readList = () => lists.get(agentId) ?? null;
  const shared = useSyncExternalStore(subscribe, readList, readList);
  // What became of this caller's own reads. `over` is the list an error left in place
  const [own, setOwn] = useState<{ agentId: string; loading: boolean; error: string | null; over: SkillsList | null }>(
    { agentId, loading: false, error: null, over: null },
  );
  if (own.agentId !== agentId) setOwn({ agentId, loading: false, error: null, over: null });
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
    setOwn((now) => (now.agentId === agentId ? { ...now, loading: true } : now));
    const over = lists.get(agentId) ?? null;
    reads += 1;
    const asked = reads;

    let result: { error: string | null; list?: SkillsList } = { error: null };
    try {
      const res = await fetchGatewayRoute(`${SKILLS_URL}?${new URLSearchParams({ agentId })}`, { signal: request.controller.signal });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; skills?: Skill[]; error?: string } | null;
      if (!isGatewayUnsupported(data)) {
        if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to fetch skills');
        result = { error: null, list: { skills: data.skills ?? [], readAt: Date.now(), connection: gatewayRouteEpochNow(), asked } };
      }
    } catch (err) {
      result = { error: (err as Error).message };
    }
    if (request.controller.signal.aborted || requestRef.current !== request) return;
    requestRef.current = null;
    if (result.list) keep(agentId, result.list);
    setOwn((now) => (now.agentId === agentId ? { agentId, loading: false, error: result.error, over } : now));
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

  const list = unavailable ? null : shared;
  return {
    skills: list?.skills ?? NONE,
    /** A list was read, even an empty one. */
    known: list !== null,
    isLoading: own.loading,
    /** Why this caller's last read failed, until anybody reads a newer list. */
    error: own.over === shared ? own.error : null,
    refresh,
    readAgain,
    unavailable,
  };
}
