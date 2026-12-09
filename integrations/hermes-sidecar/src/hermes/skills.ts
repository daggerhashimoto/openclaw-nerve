/**
 * Hermes skills and toolsets.
 *
 * - toolsets: GET /v1/toolsets (gateway/platforms/api_server.py:2395) lists the API platform's
 *   toolsets, each with `enabled` and its `tools` (test/fixtures/toolsets.json). HS-05 reads it to
 *   tell whether `clarify` is on (the `hermes-api-server` toolset leaves it out by default,
 *   tools/toolsets.py:210-213); HS-09 may probe it too. Here so neither edits the other's area.
 *
 * Skills (`GET /v1/skills`, :2383) are not edited by v1; a card that needs them adds the call here.
 */
import type { HermesTransport } from './http.js';

export interface HermesToolset {
  name: string;
  label?: string;
  description?: string;
  enabled: boolean;
  configured?: boolean;
  tools: string[];
}

export interface SkillsApi {
  toolsets(): Promise<HermesToolset[]>;
}

export function createSkillsApi(transport: HermesTransport): SkillsApi {
  return {
    async toolsets() {
      const res = await transport.request({ method: 'GET', path: ['v1', 'toolsets'] });
      const data = (res.body as { data?: unknown } | null)?.data;
      if (!Array.isArray(data)) return [];
      return data.flatMap((raw): HermesToolset[] => {
        if (!raw || typeof raw !== 'object') return [];
        const t = raw as Record<string, unknown>;
        if (typeof t.name !== 'string') return [];
        return [{
          name: t.name,
          ...(typeof t.label === 'string' ? { label: t.label } : {}),
          ...(typeof t.description === 'string' ? { description: t.description } : {}),
          enabled: t.enabled === true,
          ...(typeof t.configured === 'boolean' ? { configured: t.configured } : {}),
          tools: Array.isArray(t.tools) ? t.tools.filter((x): x is string => typeof x === 'string') : [],
        }];
      });
    },
  };
}
