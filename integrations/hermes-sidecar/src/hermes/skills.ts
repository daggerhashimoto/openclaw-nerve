/**
 * Hermes skills API: seam for a wave 1 card that needs `GET /v1/skills` or `GET /v1/toolsets`
 * (gateway/platforms/api_server.py:2383). v1 of the sidecar does not edit skills.
 */
import type { HermesTransport } from './http.js';

export type SkillsApi = Record<string, never>;

export function createSkillsApi(_transport: HermesTransport): SkillsApi {
  return {};
}
