/**
 * Hermes skills and toolsets.
 *
 * - toolsets: GET /v1/toolsets (gateway/platforms/api_server.py:2395) lists the API platform's
 *   toolsets, each with `enabled` and its `tools` (test/fixtures/toolsets.json). HS-05 reads it to
 *   tell whether `clarify` is on (the `hermes-api-server` toolset leaves it out by default,
 *   tools/toolsets.py:210-213); HS-09 may probe it too. Here so neither edits the other's area.
 * - skills: GET /v1/skills (gateway/platforms/api_server.py:2383-2392) lists the skills Hermes
 *   offers: `sort_skills(find_all_skills(skip_disabled=False))` (tools/skills_tool.py:376-386),
 *   so every loadable skill whose platform, environment and app checks pass, without the skills
 *   config.yaml disables, sorted by category then name. Each row is `{name, description,
 *   category}` only (test/fixtures/hs-14-skills.json). `name` is what Hermes loads the skill by:
 *   the declared name, or the path relative to its skills root when two skills of one root share
 *   a name (agent/skill_utils.py:473-514, `load_name`). HS-14 reads it for `skills.status`.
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

/** One skill Hermes offers (GET /v1/skills). */
export interface HermesSkill {
  name: string;
  description: string;
  /** The skill's first directory under its skills root, or null for a skill at the root. */
  category: string | null;
}

/** How many skills one listing takes in; past it the listing says it was cut. */
export const MAX_LISTED_SKILLS = 2_000;
/** Hermes caps a name at 64 characters (tools/skill_manager_tool.py:106); a relative-path name can be longer. */
const MAX_SKILL_NAME = 512;
/** Hermes cuts a description at 1024 characters (tools/skills_tool_plugin.py:39-42, MAX_DESCRIPTION_LENGTH). */
const MAX_SKILL_DESCRIPTION = 1_024;
const MAX_CATEGORY = 256;

export interface SkillsApi {
  toolsets(): Promise<HermesToolset[]>;
  /** The skills Hermes offers, in its order; `truncated` when there were more than MAX_LISTED_SKILLS. */
  list(): Promise<{ skills: HermesSkill[]; truncated: boolean }>;
}

/**
 * The rows of a GET /v1/skills body Hermes could have sent. A row without a usable name is
 * dropped; text is cut to Hermes' own limits, since the body is untrusted.
 */
export function parseSkillsList(body: unknown): { skills: HermesSkill[]; truncated: boolean } {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return { skills: [], truncated: false };
  const skills: HermesSkill[] = [];
  let truncated = false;
  for (const raw of data) {
    if (skills.length >= MAX_LISTED_SKILLS) {
      truncated = true;
      break;
    }
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.name !== 'string' || row.name.trim() === '' || row.name.length > MAX_SKILL_NAME) continue;
    skills.push({
      name: row.name,
      // find_all_skills can hand back a null description (skills_tool.py:355-357 keeps a null value)
      description: typeof row.description === 'string' ? row.description.slice(0, MAX_SKILL_DESCRIPTION) : '',
      category: typeof row.category === 'string' && row.category !== '' ? row.category.slice(0, MAX_CATEGORY) : null,
    });
  }
  return { skills, truncated };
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

    async list() {
      const res = await transport.request({ method: 'GET', path: ['v1', 'skills'] });
      return parseSkillsList(res.body);
    },
  };
}
