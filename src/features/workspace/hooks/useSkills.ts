/**
 * useSkills: fetch skills list from the server.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { fetchGatewayRoute, gatewayLacksNow, useGatewayLacks } from '@/lib/gatewayMethods';
import { isGatewayUnsupportedResponse } from '@/lib/gatewayPolicy';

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

/** Hook to fetch installed skills and their missing-dependency status from the gateway. */
export function useSkills(agentId: string = 'main') {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController>(undefined);
  const requestVersionRef = useRef(0);
  const agentIdRef = useRef(agentId);
  // A gateway that lists its methods without skills.status has no OpenClaw skills: nothing is asked.
  const unavailable = useGatewayLacks('skills.status');

  const refresh = useCallback(async () => {
    if (gatewayLacksNow('skills.status')) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const requestAgentId = agentId;
    const requestVersion = ++requestVersionRef.current;
    const params = new URLSearchParams({ agentId: requestAgentId });

    setIsLoading(true);
    setError(null);

    try {
      const res = await fetchGatewayRoute(`/api/skills?${params.toString()}`, { signal: controller.signal });
      if (controller.signal.aborted || requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return;
      }

      const data = (await res.json().catch(() => null)) as { ok?: boolean; skills?: Skill[]; error?: string } | null;
      if (isGatewayUnsupportedResponse(res.status, data)) {
        setSkills([]);
        setIsLoading(false);
        return;
      }
      if (!res.ok || !data?.ok) throw new Error(data?.error || 'Failed to fetch skills');

      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return;
      }

      setSkills(data.skills || []);
      setIsLoading(false);
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        return;
      }
      if (requestVersionRef.current !== requestVersion || agentIdRef.current !== requestAgentId) {
        return;
      }
      setError((err as Error).message);
      setIsLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    agentIdRef.current = agentId;
    requestVersionRef.current += 1;
    abortRef.current?.abort();
    setSkills([]);
    setIsLoading(false);
    setError(null);
    void refresh();

    return () => abortRef.current?.abort();
  }, [agentId, refresh]);

  return { skills, isLoading, error, refresh, unavailable };
}
